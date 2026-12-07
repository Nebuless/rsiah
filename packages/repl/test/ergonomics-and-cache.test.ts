import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HARNESS_MANIFEST,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type TranscriptContext,
} from "@harsi/core";
import {
  buildReplPrimer,
  createPromptSections,
  previewContext,
  ReplSupervisor,
  resolveModelProfile,
  SECTION_4_1_ORDER,
} from "@harsi/repl";
import { runDoctor } from "@harsi/cli";
import {
  cleanupSharedTestKernelPython,
  createDurableReplBundle,
  createReplTestFixture,
} from "./helpers.js";

const execFileAsync = promisify(execFile);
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

describe("AC 6, AC 7 & AC 8: Small-model ergonomics, 8-section prompt cache stability, and doctor venv", () => {
  it("classifies ModelProfile, strips fences, auto-executes unawaited coroutines, truncates stdout with _last_out + 60/40 hint, formats ToolArgumentError, and loads tools.describe cards", async () => {
    // 1. ModelProfile classification
    expect(resolveModelProfile("qwen3.5:27b", DEFAULT_HARNESS_MANIFEST).profile).toBe("small");
    expect(resolveModelProfile("llama3.1:8b-instruct", DEFAULT_HARNESS_MANIFEST).profile).toBe("small");
    expect(resolveModelProfile("claude-sonnet-4-6", DEFAULT_HARNESS_MANIFEST).profile).toBe("frontier");
    expect(resolveModelProfile("gpt-5.4", DEFAULT_HARNESS_MANIFEST).profile).toBe("frontier");

    const fixture = await createReplTestFixture();
    cleanups.push(fixture.cleanup);

    // Seed guidance cards via controller or seedToolGuidance
    const { seedToolGuidance } = await import("@harsi/repl");
    await seedToolGuidance(`${fixture.piHome}/harness`);

    const smallSup = new ReplSupervisor({
      piHome: fixture.piHome,
      workspaceDir: fixture.workspaceDir,
      convId: "ergonomics-small",
      modelProfile: "small",
      pythonBin: fixture.venvPython,
      noSandbox: true,
    });
    cleanups.push(() => smallSup.shutdown());
    await smallSup.start();

    // 2. Small profile strips double-wrapped ```python fences
    const fencedCode = "```python\nx_fenced = 123\nprint(x_fenced)\n```";
    const fencedRes = await smallSup.exec(fencedCode);
    expect(fencedRes.ok).toBe(true);
    expect(fencedRes.stdout.trim()).toBe("123");

    // 3. Unawaited coroutine auto-exec + 1-line `await` hint
    const unawaitedRes = await smallSup.exec("refine.status()", {
      onToolCall: async () => ({ ok: true, status: "idle" }),
    });
    expect(unawaitedRes.ok).toBe(true);
    expect(unawaitedRes.unawaitedHint).toBe(true);
    expect(unawaitedRes.stdout).toMatch(/auto-executed unawaited coroutine.*await/i);

    // 4. Stdout cap: 3,000 for small + _last_out + 60% head / 40% tail slicing hint
    const bigPrintRes = await smallSup.exec(
      "head = 'A' * 2500\ntail = 'Z' * 2500\nprint(head + tail, end='')",
    );
    expect(bigPrintRes.ok).toBe(true);
    expect(bigPrintRes.truncated).toBe(true);
    expect(bigPrintRes.stdout).toContain("_last_out");
    expect(bigPrintRes.stdout).toContain("60%");
    expect(bigPrintRes.stdout).toContain("40%");
    expect(bigPrintRes.stdout.startsWith("AAA")).toBe(true);
    expect(bigPrintRes.stdout.endsWith("ZZZ")).toBe(true);

    const lastOutLen = await smallSup.exec("print(len(_last_out))");
    expect(lastOutLen.stdout.trim()).toBe("5000");

    // 4b. Frontier profile caps at 4,000 chars (so 3,500 chars is NOT truncated on frontier, IS truncated on small)
    const midSmallRes = await smallSup.exec("print('M' * 3500, end='')");
    expect(midSmallRes.truncated).toBe(true);

    await smallSup.configure({ modelProfile: "frontier" });
    const midFrontierRes = await smallSup.exec("print('M' * 3500, end='')");
    expect(midFrontierRes.truncated).toBe(false);
    expect(midFrontierRes.stdout.length).toBe(3500);

    // 5. ToolArgumentError compact format (signature + concrete issue + 1-line example, no noisy traceback)
    const argErrRes = await smallSup.exec("fs.edit(path='a.txt', oldText='foo')");
    expect(argErrRes.ok).toBe(false);
    expect(argErrRes.formattedError).toContain("ToolArgumentError:");
    expect(argErrRes.formattedError).toContain("fs.edit(");
    expect(argErrRes.formattedError).toContain("Example:");
    expect(argErrRes.formattedError).not.toContain("pydantic");

    // 6. tools.describe('ns.fn') reads <= 8-line Tier-1 card from <piHome>/harness/tools/guidance/<ns>.json
    const cardRes = await smallSup.exec("print(tools.describe('fs.edit'))");
    expect(cardRes.ok).toBe(true);
    const cardLines = cardRes.stdout.trim().split("\n");
    expect(cardLines.length).toBeLessThanOrEqual(8);
    expect(cardRes.stdout).toContain("fs.edit");
    expect(cardRes.stdout).toContain("Example:");

    const spawnBgCardRes = await smallSup.exec("print(tools.describe('sh.spawn_bg'))");
    expect(spawnBgCardRes.ok).toBe(true);
    expect(spawnBgCardRes.stdout.trim().split("\n").length).toBeLessThanOrEqual(8);
    expect(spawnBgCardRes.stdout).toContain("sh.spawn_bg(");
    expect(spawnBgCardRes.stdout).toContain("Example:");
  }, 45_000);

  it("documents bwrap vs sh.run/sh.spawn_bg network-namespace split deterministically in both small and frontier <repl-primer> profiles", () => {
    for (const profile of ["small", "frontier"] as const) {
      const primerA = buildReplPrimer(profile);
      const primerB = buildReplPrimer(profile);
      expect(primerA).toBe(primerB);
      expect(primerA).toMatch(/subprocess/i);
      expect(primerA).toMatch(/bwrap/i);
      expect(primerA).toMatch(/loopback/i);
      expect(primerA).toMatch(/sh\.run/);
      expect(primerA).toMatch(/sh\.spawn_bg/);
      expect(primerA).toMatch(/host network namespace/i);
    }
  });

  it("assembles all 8 Section 4.1 prompt sections in order, computes previewContext(), and keeps system prompt byte-identical across 10 Pi Durable turns", async () => {
    const bundle = await createDurableReplBundle({
      replOptions: {
        noSandbox: true,
        modelProfile: "small",
        roleBody: "You are the test engineer role.",
      },
      instructions: "Follow workspace conventions.",
    });
    cleanups.push(bundle.cleanup);

    // Verify Section 4.1 order and previewContext().
    const sections = createPromptSections({
      piHome: bundle.fixture.piHome,
      modelProfile: "small",
      roleBody: "You are the test engineer role.",
      instructions: "Follow workspace conventions.",
      includeInstructionsSection: true,
    });
    expect(sections.map((s) => s.key)).toEqual([
      "core",
      "repl-primer",
      "memory-policy",
      "standing-instructions",
      "role",
      "prompt-addenda",
      "goal-state",
      "instructions",
    ]);
    expect(SECTION_4_1_ORDER).toEqual([
      "core",
      "repl-primer",
      "memory-policy",
      "standing-instructions",
      "role",
      "prompt-addenda",
      "goal-state",
      "instructions",
    ]);

    const root = await bundle.harness.root(bundle.ctx);

    const previewIdle = await previewContext({
      piHome: bundle.fixture.piHome,
      conversationId: root.id,
      modelProfile: "small",
      roleBody: "You are the test engineer role.",
      instructions: "Follow workspace conventions.",
    });
    expect(previewIdle.sections.map((s) => s.name)).toEqual([
      "core",
      "repl-primer",
      "memory-policy",
      "standing-instructions",
      "role",
      "instructions",
    ]);
    expect(previewIdle.cacheBoundarySectionIndex).toBe(4);
    expect(previewIdle.totalTokens).toBeGreaterThan(0);

    const previewActiveGoal = await previewContext({
      piHome: bundle.fixture.piHome,
      conversationId: root.id,
      modelProfile: "small",
      roleBody: "You are the test engineer role.",
      tier1OverlayNotes: ["Remember to keep diffs tiny."],
      activeGoal: "Finish Phase 2",
      goalStatus: "active",
      instructions: "Follow workspace conventions.",
    });
    expect(previewActiveGoal.sections.map((s) => s.name)).toEqual(SECTION_4_1_ORDER);
    expect(previewActiveGoal.cacheBoundarySectionIndex).toBe(4);

    // 10-turn Pi Durable fauxProvider prompt-cache stability test.
    const observedSystemPrompts: string[] = [];
    const observedToolNames: string[][] = [];
    let turnIndex = 0;

    bundle.faux.setResponses(
      Array.from({ length: 10 }, (_, idx) => {
        const turnNum = idx + 1;
        return [
          (context: TranscriptContext) => {
            turnIndex += 1;
            const sysPrompt = getCurrentSystemPrompt(context.messages) ?? "";
            observedSystemPrompts.push(sysPrompt);
            const tools = getCurrentTools(context.messages) ?? [];
            observedToolNames.push(tools.map((t) => t.name));
            return fauxAssistantMessage(
              [fauxToolCall("repl_exec", { code: `t_val = ${turnNum}; print(t_val)` })],
              { stopReason: "toolUse" },
            );
          },
          (context: TranscriptContext) => {
            const sysPrompt = getCurrentSystemPrompt(context.messages) ?? "";
            expect(sysPrompt).toBe(observedSystemPrompts[0]);
            return fauxAssistantMessage(`Completed turn ${turnNum}`);
          },
        ];
      }).flat(),
    );

    for (let t = 1; t <= 10; t++) {
      const sub = await root.submit({ type: "input", content: `Turn ${t}` }, bundle.ctx);
      const settled = await sub.wait(bundle.ctx);
      expect(settled.status).toBe("done");
    }

    expect(turnIndex).toBe(10);
    expect(observedSystemPrompts).toHaveLength(10);
    const baselinePrompt = observedSystemPrompts[0]!;
    expect(baselinePrompt).toContain("# Harsi Core System Prompt");
    expect(baselinePrompt).toContain("<repl-primer>");
    expect(baselinePrompt).toContain("bwrap");
    expect(baselinePrompt).toContain("sh.spawn_bg");
    expect(baselinePrompt).toContain("<memory-policy>");
    expect(baselinePrompt).toContain("<standing-instructions>");
    expect(baselinePrompt).toContain("<role>");
    expect(baselinePrompt).toContain("<instructions>");
    expect(baselinePrompt).not.toContain("<active-goal>");

    for (let i = 1; i < observedSystemPrompts.length; i++) {
      expect(observedSystemPrompts[i]).toBe(baselinePrompt);
      expect(observedToolNames[i]).toEqual(["repl_exec"]);
    }
  }, 45_000);

  it("verifies harsi doctor --fix installs importable harsi_kernel in <piHome>/venv", async () => {
    const fixture = await createReplTestFixture();
    cleanups.push(fixture.cleanup);

    const reportBefore = await runDoctor({ piHome: fixture.piHome, noSandbox: true });
    expect(reportBefore.checks.find((c) => c.id === "python_venv")?.status).toBe("fail");

    const reportFixed = await runDoctor({
      piHome: fixture.piHome,
      fix: true,
      noSandbox: true,
    });
    expect(reportFixed.ok).toBe(true);
    const pyCheck = reportFixed.checks.find((c) => c.id === "python_venv");
    expect(pyCheck?.status).toBe("pass");
    expect(pyCheck?.fixed).toBe(true);

    const venvPython = `${fixture.piHome}/venv/bin/python`;
    const { stdout } = await execFileAsync(venvPython, [
      "-c",
      "import harsi_kernel.worker; from harsi_kernel.namespaces import NAMESPACE_NAMES; print(len(NAMESPACE_NAMES))",
    ]);
    expect(stdout.trim()).toBe("12");
  }, 30_000);

  it("supports bare namespace listing, fuzzy ToolArgumentError suggestions, and intact card lookup in tools.describe()", async () => {
    const fixture = await createReplTestFixture();
    cleanups.push(fixture.cleanup);

    const { seedToolGuidance } = await import("@harsi/repl");
    await seedToolGuidance(`${fixture.piHome}/harness`);

    const sup = new ReplSupervisor({
      piHome: fixture.piHome,
      workspaceDir: fixture.workspaceDir,
      convId: "tools-describe-discovery",
      pythonBin: fixture.venvPython,
      noSandbox: true,
    });
    cleanups.push(() => sup.shutdown());
    await sup.start();

    // 1. Bare namespaces return compact formatted summaries instead of failing.
    const fsNs = await sup.exec("print(tools.describe('fs'))");
    expect(fsNs.ok).toBe(true);
    expect(fsNs.stdout).toContain("fs —");
    for (const fn of ["fs.read", "fs.write", "fs.edit", "fs.glob", "fs.grep", "fs.ls"]) {
      expect(fsNs.stdout).toContain(fn);
    }

    const shNs = await sup.exec("print(tools.describe('sh'))");
    expect(shNs.ok).toBe(true);
    expect(shNs.stdout).toContain("sh.run");

    const harnessNs = await sup.exec("print(tools.describe('harness'))");
    expect(harnessNs.ok).toBe(true);
    expect(harnessNs.stdout).toContain("harness.list");
    expect(harnessNs.stdout).toContain("harness.upsert_skill");

    // 2. Existing tools.describe('fs.read') card behavior remains intact.
    const fsRead = await sup.exec("print(tools.describe('fs.read'))");
    expect(fsRead.ok).toBe(true);
    expect(fsRead.stdout.trim().split("\n").length).toBeLessThanOrEqual(8);
    expect(fsRead.stdout).toContain("fs.read(path: str");
    expect(fsRead.stdout).toContain("Example:");

    // 3. Unknown qualified names raise compact ToolArgumentError with fuzzy suggestions.
    const fsListErr = await sup.exec("tools.describe('fs.list')");
    expect(fsListErr.ok).toBe(false);
    expect(fsListErr.formattedError).toContain("ToolArgumentError:");
    expect(fsListErr.formattedError).toContain("Did you mean:");
    expect(fsListErr.formattedError).toContain("fs.ls");

    const fsMkdirErr = await sup.exec("tools.describe('fs.mkdir')");
    expect(fsMkdirErr.ok).toBe(false);
    expect(fsMkdirErr.formattedError).toContain("ToolArgumentError:");
    expect(fsMkdirErr.formattedError).toContain("Did you mean:");
    expect(fsMkdirErr.formattedError).toContain("fs.write");
    expect(fsMkdirErr.formattedError).toContain("sh.run");

    // 4. Unknown bare name raises ToolArgumentError with namespace suggestion.
    const filesErr = await sup.exec("tools.describe('files')");
    expect(filesErr.ok).toBe(false);
    expect(filesErr.formattedError).toContain("ToolArgumentError:");
    expect(filesErr.formattedError).toContain("Did you mean: fs");

    // 5. Run the Python unittest suite directly against the installed kernel venv.
    const pythonTestsDir = path.resolve(import.meta.dirname, "../../../python/tests");
    const pyTestRes = await execFileAsync(fixture.venvPython, [
      "-m",
      "unittest",
      "discover",
      "-s",
      pythonTestsDir,
      "-v",
    ]);
    expect(pyTestRes.stderr + pyTestRes.stdout).toContain("OK");
  }, 45_000);
});
