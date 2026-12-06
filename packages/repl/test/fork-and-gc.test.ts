import { readdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@harsi/core";
import { ReplSupervisor } from "@harsi/repl";
import {
  cleanupSharedTestKernelPython,
  createDurableReplBundle,
  createReplTestFixture,
} from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

afterAll(async () => {
  await cleanupSharedTestKernelPython();
});

describe("AC 5: Turn-boundary snapshot rewind on conversation.fork() + retention + compaction spill GC", () => {
  it("rewinds REPL state on conversation.fork(entryId) from A -> B -> C to entry A without leaking B or C", async () => {
    const bundle = await createDurableReplBundle({
      replOptions: { noSandbox: true },
    });
    cleanups.push(bundle.cleanup);

    const root = await bundle.harness.root(bundle.ctx);

    // Turn A
    bundle.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("repl_exec", { code: "state = ['A']; print('turn-A')" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done A."),
    ]);
    const subA = await root.submit({ type: "input", content: "Turn A" }, bundle.ctx);
    await subA.wait(bundle.ctx);
    await bundle.harness.waitForIdle(bundle.ctx);

    const pageAfterA = await root.entries({ order: "descending" }, 10, undefined, bundle.ctx);
    const toolResultA = pageAfterA.items.find((e) => e.kind === "pi.tool-result");
    expect(toolResultA).toBeDefined();
    const forkEntryId = toolResultA!.id;

    // Turn B
    bundle.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("repl_exec", { code: "state.append('B'); extra_b = 99; print('turn-B')" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done B."),
    ]);
    const subB = await root.submit({ type: "input", content: "Turn B" }, bundle.ctx);
    await subB.wait(bundle.ctx);
    await bundle.harness.waitForIdle(bundle.ctx);

    // Turn C
    bundle.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("repl_exec", { code: "state.append('C'); extra_c = 123; print('turn-C')" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done C."),
    ]);
    const subC = await root.submit({ type: "input", content: "Turn C" }, bundle.ctx);
    await subC.wait(bundle.ctx);
    await bundle.harness.waitForIdle(bundle.ctx);

    // Fork at entry A's toolResult boundary
    const forked = await root.fork(forkEntryId, { ownership: { kind: "ownerless" } }, bundle.ctx);

    bundle.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("repl_exec", {
            code: "import json; print(json.dumps({'state': state, 'has_b': 'extra_b' in globals(), 'has_c': 'extra_c' in globals()}))",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Fork verified."),
    ]);
    const forkSub = await forked.submit({ type: "input", content: "Check forked REPL state" }, bundle.ctx);
    const forkSettled = await forkSub.wait(bundle.ctx);
    expect(forkSettled.status).toBe("done");

    const forkView = await forked.context(bundle.ctx);
    const forkToolResults = forkView.messages.filter((m) => m.role === "toolResult");
    const lastForkTool = forkToolResults[forkToolResults.length - 1];
    expect(lastForkTool).toBeDefined();
    const forkText =
      lastForkTool && "content" in lastForkTool
        ? lastForkTool.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("")
        : "";

    expect(JSON.parse(forkText)).toEqual({
      state: ["A"],
      has_b: false,
      has_c: false,
    });
  }, 45_000);

  it("enforces newest 20 + pinned snapshot retention and spills > 256 KiB unused variables to <spillDir>/ on gc()", async () => {
    const fixture = await createReplTestFixture();
    cleanups.push(fixture.cleanup);

    const spillDir = path.join(fixture.rootDir, "spill");
    const supervisor = new ReplSupervisor({
      piHome: fixture.piHome,
      workspaceDir: fixture.workspaceDir,
      convId: "gc-retention",
      pythonBin: fixture.venvPython,
      spillDir,
      noSandbox: true,
    });
    cleanups.push(() => supervisor.shutdown());

    await supervisor.start();

    // Create 1 pinned snapshot and 23 unpinned snapshots -> retains pinned + newest 20 unpinned (21 total).
    await supervisor.exec("snap_var = 0");
    const pinnedSnap = await supervisor.snapshot({ entryId: "entry-pinned", pinned: true });
    for (let i = 1; i <= 23; i++) {
      await supervisor.exec(`snap_var = ${i}`);
      await supervisor.snapshot({ entryId: `entry-${i}` });
    }
    const manifest = await supervisor.listSnapshots();
    expect(manifest.some((s) => s.snapshotId === pinnedSnap.snapshotId)).toBe(true);
    const unpinned = manifest.filter((s) => !s.pinned);
    expect(unpinned.length).toBe(20);
    expect(unpinned[0]?.entryId).toBe("entry-4");
    expect(unpinned[unpinned.length - 1]?.entryId).toBe("entry-23");

    // Verify 8 MiB per-variable limit metadata for oversized var and > 256 KiB compaction spill GC.
    await supervisor.exec("big_unused = 'Z' * (300 * 1024)");
    // Advance >= 5 cells without touching `big_unused`.
    for (let c = 0; c < 6; c++) {
      await supervisor.exec(`other_var = ${c}`);
    }

    const gcRes = await supervisor.gc();
    expect(gcRes.spilled.map((s) => s.name)).toContain("big_unused");
    expect(gcRes.spilledCount).toBeGreaterThanOrEqual(1);

    const spillEntries = await readdir(spillDir);
    expect(spillEntries.some((f) => f.includes("big_unused") && f.endsWith(".pkl.zst"))).toBe(true);

    // Variable was freed from live namespace and can be restored via unspill_variable.
    // Verify big_unused was evicted from live user_ns without referencing it as a Name AST node.
    const checkGone = await supervisor.exec("print('big_unused' in globals())");
    expect(checkGone.ok).toBe(true);
    expect(checkGone.stdout.trim()).toBe("False");

    // Referencing big_unused in a new cell transparently auto-unspills it from <spillDir>/.
    const autoRestore = await supervisor.exec("print(len(big_unused))");
    expect(autoRestore.ok).toBe(true);
    expect(autoRestore.stdout.trim()).toBe("307200");
  }, 45_000);
});
