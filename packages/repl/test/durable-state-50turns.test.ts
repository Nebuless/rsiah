import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@harsi/core";
import { cleanupSharedTestKernelPython, createDurableReplBundle } from "./helpers.js";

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

describe("AC 4: 50-turn stateful REPL with mid-run SIGKILL crash recovery", () => {
  it("runs 50 sequential turns through Pi Durable Harness, recovers from SIGKILL at turn 25, and preserves all state", async () => {
    const bundle = await createDurableReplBundle({
      replOptions: {
        noSandbox: false,
        readOnly: true,
      },
    });
    cleanups.push(bundle.cleanup);

    const root = await bundle.harness.root(bundle.ctx);
    const totalTurns = 50;

    for (let turn = 1; turn <= totalTurns; turn++) {
      const code =
        turn === 1
          ? [
              "history = [1]",
              "counter = 1",
              "print(f'turn=1 counter={counter} len={len(history)}')",
            ].join("\n")
          : [
              `history.append(${turn})`,
              `counter += ${turn}`,
              `print(f'turn=${turn} counter={counter} len={len(history)}')`,
            ].join("\n");

      bundle.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("repl_exec", { code })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(`Turn ${turn} done.`),
      ]);

      const sub = await root.submit({ type: "input", content: `Turn ${turn}` }, bundle.ctx);
      const settled = await sub.wait(bundle.ctx);
      expect(settled.status).toBe("done");

      // Wait for turn-boundary snapshot hook task before killing at turn 25.
      await bundle.harness.waitForIdle(bundle.ctx);

      if (turn === 25) {
        const sup = bundle.controller.getSupervisor(root.id);
        const killedPid = sup.killWorker("SIGKILL");
        expect(killedPid).not.toBeNull();
        // Yield briefly so the exit event settles cleanly before turn 26 spawns & restores.
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    // Final verification cell in the recovered REPL worker.
    bundle.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("repl_exec", {
            code: "import json; print(json.dumps({'counter': counter, 'len': len(history), 'first': history[0], 'last': history[-1]}))",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Verification complete."),
    ]);

    const verifySub = await root.submit({ type: "input", content: "Verify final state" }, bundle.ctx);
    const verifySettled = await verifySub.wait(bundle.ctx);
    expect(verifySettled.status).toBe("done");

    const view = await root.context(bundle.ctx);
    const toolResults = view.messages.filter((m) => m.role === "toolResult");
    const lastResult = toolResults[toolResults.length - 1];
    expect(lastResult).toBeDefined();
    const text =
      lastResult && "content" in lastResult
        ? lastResult.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("")
        : "";
    const parsed = JSON.parse(text) as {
      counter: number;
      len: number;
      first: number;
      last: number;
    };
    expect(parsed).toEqual({
      counter: 1275,
      len: 50,
      first: 1,
      last: 50,
    });
  }, 120_000);
});
