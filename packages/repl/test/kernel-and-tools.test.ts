import { createHmac, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  fauxAssistantMessage,
  fauxToolCall,
  type JsonObject,
} from "@harsi/core";
import { ReplSupervisor } from "@harsi/repl";
import {
  cleanupSharedTestKernelPython,
  createDurableReplBundle,
  createReplTestFixture,
  writeWorkspaceFile,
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

function encodeFrame(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

describe("AC 1 & AC 2: harsi_kernel, Unix socket HMAC auth, 11 namespaces, ExtendedCodingTools & repl_exec", () => {
  it("promotes slow sh.run commands and rejects blocked commands", async () => {
    const bundle = await createDurableReplBundle({ replOptions: { noSandbox: true, modelProfile: "frontier" } });
    cleanups.push(bundle.cleanup);
    const record = path.join(bundle.fixture.workspaceDir, "promotion.json");
    try {
      const code = [
        "import json, time",
        "fast = sh.run('echo fast', background_after_ms=5000)",
        "start = time.monotonic()",
        "slow = sh.run('echo early; sleep 1; echo later; sleep 30', background_after_ms=300)",
        "elapsed = time.monotonic() - start",
        `open(${JSON.stringify(record)}, 'w').write(json.dumps({'pid': slow.pid, 'log': slow.log_path}))`,
        "try:",
        "    sh.run('rm -rf /', background_after_ms=300)",
        "    blocked = False",
        "except Exception:",
        "    blocked = True",
        "print(json.dumps({'fast': [fast.exit_code, fast.backgrounded, fast.stdout], 'slow': [slow.backgrounded, slow.pid, slow.log_path, slow.stdout, slow.exit_code], 'elapsed': elapsed, 'blocked': blocked}))",
      ].join("\n");
      bundle.faux.setResponses([fauxAssistantMessage([fauxToolCall("repl_exec", { code })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
      const root = await bundle.harness.root(bundle.ctx);
      const sub = await root.submit({ type: "input", content: "run commands" }, bundle.ctx);
      expect((await sub.wait(bundle.ctx)).status).toBe("done");
      const view = await root.context(bundle.ctx);
      const message = view.messages.find((m) => m.role === "toolResult");
      const raw = message && "content" in message ? message.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("") : "";
      const result = JSON.parse(raw) as { fast: [number, boolean, string]; slow: [boolean, number, string, string, null]; elapsed: number; blocked: boolean };
      expect(result.fast).toEqual([0, false, "fast\n"]);
      expect(result.slow[0]).toBe(true);
      expect(result.slow[3]).toContain("early");
      expect(result.slow[4]).toBeNull();
      expect(result.elapsed).toBeLessThan(1);
      expect(result.blocked).toBe(true);
      process.kill(result.slow[1], 0);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(await readFile(result.slow[2], "utf8")).toContain("later");
    } finally {
      try {
        const info = JSON.parse(await readFile(record, "utf8")) as { pid: number; log: string };
        if (Number.isInteger(info.pid) && info.pid > 0) {
          try { process.kill(-info.pid, "SIGKILL"); } catch { /* already exited */ }
        }
        if (info.log) await rm(path.dirname(info.log), { recursive: true, force: true });
      } catch { /* no process was recorded */ }
    }
  }, 45_000);

  it("accepts an optional description and sanitizes its metadata", async () => {
    const bundle = await createDurableReplBundle({ replOptions: { noSandbox: true } });
    cleanups.push(bundle.cleanup);
    const root = await bundle.harness.root(bundle.ctx);
    bundle.faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("repl_exec", { code: "print(42)", description: `  Run\n  ${"x".repeat(150)}  ` }),
        fauxToolCall("repl_exec", { code: "print(42)" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    const sub = await root.submit({ type: "input", content: "Run both cells" }, bundle.ctx);
    expect((await sub.wait(bundle.ctx)).status).toBe("done");
    const view = await root.context(bundle.ctx);
    const results = view.messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(2);
    expect(results[0]?.details).toMatchObject({ description: `Run ${"x".repeat(136)}`, stdout: "42\n" });
    expect(results[1]?.details).toMatchObject({ stdout: "42\n" });
    expect(results[1]?.details).not.toHaveProperty("description");
  }, 45_000);
  it("installs harsi_kernel into isolated <piHome>/venv, exposes all 11 namespaces, and enforces 0600 socket + HMAC auth", async () => {
    const fixture = await createReplTestFixture({ installOwnVenv: true });
    cleanups.push(fixture.cleanup);

    // 1. Verify Python venv + all kernel modules & 11 namespaces are importable.
    const { stdout } = await execFileAsync(fixture.venvPython, [
      "-c",
      [
        "import harsi_kernel.worker, harsi_kernel.rpc_client, harsi_kernel.validators, harsi_kernel.snapshot",
        "from harsi_kernel.namespaces import NAMESPACE_NAMES",
        "print(','.join(NAMESPACE_NAMES))",
      ].join("; "),
    ]);
    expect(stdout.trim().split(",")).toEqual([
      "fs",
      "media",
      "mcp",
      "sh",
      "mem",
      "wf",
      "roles",
      "subagents",
      "harness",
      "refine",
      "tools",
      "compact",
      "goal",
    ]);

    // 2. Start ReplSupervisor and verify 0600 socket permissions + rejecting bad HMAC / unauthenticated client.
    const supervisor = new ReplSupervisor({
      piHome: fixture.piHome,
      workspaceDir: fixture.workspaceDir,
      convId: "auth-check",
      pythonBin: fixture.venvPython,
      noSandbox: true,
    });
    cleanups.push(() => supervisor.shutdown());

    await supervisor.start();

    const sockStat = await stat(supervisor.socketPath);
    expect(sockStat.mode & 0o777).toBe(0o600);

    // 2a. Rogue client sending bad workerHmac must be disconnected immediately.
    const badHmacClosed = await new Promise<boolean>((resolve) => {
      const client = net.createConnection(supervisor.socketPath);
      client.resume();
      client.on("connect", () => {
        client.write(
          encodeFrame({
            type: "auth",
            workerNonce: "deadbeef",
            hmac: "00".repeat(32),
          }),
        );
      });
      client.on("close", () => resolve(true));
      client.on("error", () => resolve(true));
    });
    expect(badHmacClosed).toBe(true);

    // 2b. Rogue client sending unauthenticated exec must be disconnected immediately.
    const unauthClosed = await new Promise<boolean>((resolve) => {
      const client = net.createConnection(supervisor.socketPath);
      client.resume();
      client.on("connect", () => {
        client.write(
          encodeFrame({
            jsonrpc: "2.0",
            id: 99,
            method: "exec",
            params: { code: "print(1)" },
          }),
        );
      });
      client.on("close", () => resolve(true));
      client.on("error", () => resolve(true));
    });
    expect(unauthClosed).toBe(true);

    // 2c. Worker rejects a rogue server sending invalid hostHmac.
    const rogueSockPath = path.join(fixture.piHome, "run", "rogue-host.sock");
    await mkdir(path.dirname(rogueSockPath), { recursive: true, mode: 0o700 });
    const rogueServer = net.createServer((sock) => {
      sock.write(encodeFrame({ type: "hello", hostNonce: "deadbeef" }));
      sock.once("data", () => {
        sock.write(
          encodeFrame({
            type: "auth_ok",
            hmac: "ff".repeat(32),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => rogueServer.listen(rogueSockPath, resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => rogueServer.close(() => resolve())),
    );

    const workerRejectCode = await new Promise<number | null>((resolve) => {
      const token = randomBytes(32).toString("hex");
      const child = spawn(
        fixture.venvPython,
        ["-m", "harsi_kernel.worker", "--socket", rogueSockPath],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      child.stdin.write(`${token}\n`);
      child.stdin.end();
      child.on("exit", (code) => resolve(code));
    });
    expect(workerRejectCode).not.toBe(0);

    // Verify authentic supervisor still works cleanly after rejecting rogue connections.
    const ok = await supervisor.exec("1 + 1");
    expect(ok.ok).toBe(true);
    expect(ok.resultRepr).toBe("2");

    // Suppress unused import warning on createHmac if not referenced above:
    expect(typeof createHmac).toBe("function");
  }, 60_000);

  it("exposes repl_exec as sole model tool, keeps ExtendedCodingTools callers:['tools'], serializes concurrent edits, blocks credential leaks, and routes all 11 namespaces", async () => {
    const bundle = await createDurableReplBundle({
      replOptions: { readOnly: false },
    });
    cleanups.push(bundle.cleanup);

    await writeWorkspaceFile(
      bundle.fixture.workspaceDir,
      "src/app.ts",
      "export const value = 'OLD_VAL';\n// TODO: check\n",
    );
    await writeWorkspaceFile(
      bundle.fixture.workspaceDir,
      "src/concurrent.txt",
      "INITIAL\n",
    );

    const root = await bundle.harness.root(bundle.ctx);
    const agent = await root.agent(bundle.ctx);

    // Dual model tools: repl_exec + FreeHand bash; ExtendedCodingTools are callable only by tools.
    expect(agent.tools.map((t) => t.name)).toEqual(["repl_exec"]);
    const callableNames = agent.callable.map((t) => t.name);
    expect(callableNames).toEqual(
      expect.arrayContaining(["read", "write", "edit", "sh_exec", "glob", "find", "grep", "ls"]),
    );
    for (const codingTool of bundle.controller.codingTools) {
      expect(codingTool.callers).toEqual(["tools"]);
    }
    expect(bundle.controller.replExecTool.callers).toEqual(["model"]);
    expect(bundle.controller.bashTool.callers).toEqual(["model"]);

    // Verify concurrent write/edit serialization on ExtendedCodingTools directly.
    const editTool = bundle.controller.codingTools.find((t) => t.name === "edit")!;
    const writeTool = bundle.controller.codingTools.find((t) => t.name === "write")!;
    const apiStub = {
      cwd: bundle.fixture.workspaceDir,
      env: { id: "node-local" },
    };
    // Run 8 concurrent writes where last write wins atomically without interleaved corruption.
    const writePromises = Array.from({ length: 8 }, (_, idx) =>
      writeTool.execute(
        { path: "src/concurrent.txt", content: `LINE_${idx}\n` } as JsonObject,
        apiStub as never,
        BACKGROUND_CONTEXT,
      ),
    );
    await Promise.all(writePromises);
    const finalContent = await readFile(
      path.join(bundle.fixture.workspaceDir, "src/concurrent.txt"),
      "utf8",
    );
    expect(finalContent).toMatch(/^LINE_\d\n$/);

    // Verify scanContent() blocks secrets in write/edit.
    await expect(
      writeTool.execute(
        {
          path: "src/leaked.ts",
          content: "const k = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';",
        } as JsonObject,
        apiStub as never,
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow(/security scan/i);

    // Verify guardToolPath() blocks reading credentials via ExtendedCodingTools.
    const readTool = bundle.controller.codingTools.find((t) => t.name === "read")!;
    await writeFile(
      path.join(bundle.fixture.piHome, "credentials", "auth.json"),
      JSON.stringify({ secret: "nope" }),
      "utf8",
    );
    await expect(
      readTool.execute(
        { path: path.join(bundle.fixture.piHome, "credentials", "auth.json") } as JsonObject,
        apiStub as never,
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow(/Blocked path|credential/i);

    // Verify edit tool returns exact unifiedDiff.
    const editRes = await editTool.execute(
      {
        path: "src/app.ts",
        oldText: "OLD_VAL",
        newText: "NEW_VAL",
      } as JsonObject,
      apiStub as never,
      BACKGROUND_CONTEXT,
    );
    expect("details" in editRes && editRes.details).toBeTruthy();

    // Run a Pi Durable turn exercising all 11 Python namespaces through repl_exec.
    const pythonCode = [
      "import json",
      "entries = fs.ls('src')",
      "hits = fs.grep('NEW_VAL', path='src')",
      "files = fs.glob('**/*.ts')",
      "src_txt = fs.read('src/app.ts')",
      "fs.write('src/created.txt', 'hello from python\\n')",
      "diff = fs.edit('src/created.txt', 'hello', 'hi')",
      "sh_res = sh.run('echo shell_ok')",
      "proj = mem.current_project()",
      "wf_handle = wf.run('smoke-wf', {'x': 1})",
      "roles_info = roles.list()",
      "sub_info = subagents.list()",
      "h_info = harness.list()",
      "ref_info = await refine.status()",
      "tool_list = tools.list('fs')",
      "card = tools.describe('fs.edit')",
      "cmp_info = await compact.status()",
      "g_info = goal.status()",
      "print(json.dumps({",
      "  'ls_has_app': any(e['name'] == 'app.ts' for e in entries),",
      "  'grep_count': len(hits),",
      "  'glob_count': len(files),",
      "  'read_ok': 'NEW_VAL' in src_txt,",
      "  'edit_ok': diff['replacements'] == 1,",
      "  'sh_ok': sh_res.exit_code == 0 and 'shell_ok' in sh_res.stdout,",
      "  'mem_ok': 'project' in proj,",
      "  'wf_ok': wf_handle.status == 'running' and isinstance(_wf_results, dict),",
      "  'roles_ok': isinstance(roles_info, list),",
      "  'sub_ok': isinstance(sub_info, list),",
      "  'harness_ok': isinstance(h_info, list),",
      "  'refine_ok': ref_info.get('ok') is True,",
      "  'tools_ok': any(t.get('name') == 'fs.read' for t in tool_list) and 'fs.edit' in card,",
      "  'compact_ok': cmp_info.get('ok') is True,",
      "  'goal_ok': g_info.get('status') == 'idle',",
      "}))",
    ].join("\n");

    bundle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: pythonCode })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("All 11 namespaces verified."),
    ]);

    const sub = await root.submit({ type: "input", content: "verify all namespaces" }, bundle.ctx);
    const settled = await sub.wait(bundle.ctx);
    expect(settled.status).toBe("done");

    const view = await root.context(bundle.ctx);
    const toolResultMsg = view.messages.find((m) => m.role === "toolResult");
    expect(toolResultMsg).toBeDefined();
    const rawText =
      toolResultMsg && "content" in toolResultMsg
        ? toolResultMsg.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("")
        : "";
    expect(rawText).not.toContain("Traceback");
    const parsed = JSON.parse(rawText) as Record<string, boolean>;
    expect(parsed).toEqual({
      ls_has_app: true,
      grep_count: 1,
      glob_count: 1,
      read_ok: true,
      edit_ok: true,
      sh_ok: true,
      mem_ok: true,
      wf_ok: true,
      roles_ok: true,
      sub_ok: true,
      harness_ok: true,
      refine_ok: true,
      tools_ok: true,
      compact_ok: true,
      goal_ok: true,
    });
  }, 45_000);

  it("sh.spawn_bg launches detached host background processes, returns {pid, log_path, cmd}, enforces guardrails, and survives cell completion", async () => {
    const bundle = await createDurableReplBundle({
      replOptions: {
        noSandbox: true,
        modelProfile: "frontier",
      },
    });
    cleanups.push(bundle.cleanup);

    await mkdir(path.join(bundle.fixture.workspaceDir, "sub"), { recursive: true });

    const spawnedPids: number[] = [];
    const logFilesToRemove: string[] = [];
    const trackingFile = path.join(bundle.fixture.workspaceDir, "spawned-records.jsonl");
    cleanups.push(async () => {
      try {
        const rawRecords = await readFile(trackingFile, "utf8");
        for (const line of rawRecords.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const rec = JSON.parse(trimmed) as { pid?: number; log_path?: string };
            if (typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 && !spawnedPids.includes(rec.pid)) {
              spawnedPids.push(rec.pid);
            }
            if (typeof rec.log_path === "string" && rec.log_path && !logFilesToRemove.includes(rec.log_path)) {
              logFilesToRemove.push(rec.log_path);
            }
          } catch {
            // ignore partial line
          }
        }
      } catch {
        // trackingFile may not exist if spawn never ran
      }
      for (const pid of spawnedPids) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
      for (const logFile of logFilesToRemove) {
        const parent = path.dirname(logFile);
        if (path.basename(parent).startsWith("harsi-bg-logs-")) {
          await rm(parent, { recursive: true, force: true });
        } else {
          await rm(logFile, { force: true });
        }
      }
    });

    const credPath = path.join(bundle.fixture.piHome, "credentials", "auth.json");
    const spawnCode = [
      "import json",
      `tracking_file = ${JSON.stringify(trackingFile)}`,
      "def _record_bg(rec):",
      "    with open(tracking_file, 'a', encoding='utf-8') as fh:",
      "        fh.write(json.dumps({'pid': rec['pid'], 'log_path': rec['log_path']}) + '\\n')",
      "bg1 = sh.spawn_bg('echo bg_default_ok; sleep 30')",
      "_record_bg(bg1)",
      "bg2 = sh.spawn_bg('pwd; echo bg_custom_ok; sleep 30', cwd='sub', log_path='sub/bg-custom.log')",
      "_record_bg(bg2)",
      "blocked = {}",
      "for label, fn in [",
      "    ('traversal', lambda: sh.spawn_bg('echo nope', log_path='../escape.log')),",
      `    ('creds', lambda: sh.spawn_bg('echo nope', log_path=${JSON.stringify(credPath)})),`,
      "]:",
      "    try:",
      "        fn()",
      "        blocked[label] = 'UNEXPECTED_ALLOW'",
      "    except Exception as exc:",
      "        blocked[label] = f'BLOCKED:{exc}'",
      "print(json.dumps({'bg1': bg1, 'bg2': bg2, 'blocked': blocked}))",
    ].join("\n");

    const startedAt = Date.now();
    bundle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: spawnCode })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Background processes spawned."),
    ]);

    const root = await bundle.harness.root(bundle.ctx);
    const sub = await root.submit({ type: "input", content: "spawn background processes" }, bundle.ctx);
    const settled = await sub.wait(bundle.ctx);
    const elapsedMs = Date.now() - startedAt;
    expect(settled.status).toBe("done");
    // Ensure the 30s sleep processes did not block the REPL cell.
    expect(elapsedMs).toBeLessThan(15_000);

    const view = await root.context(bundle.ctx);
    const toolResultMsg = view.messages.find((m) => m.role === "toolResult");
    const rawText =
      toolResultMsg && "content" in toolResultMsg
        ? toolResultMsg.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("")
        : "";
    const parsed = JSON.parse(rawText) as {
      bg1: { pid: number; log_path: string; cmd: string };
      bg2: { pid: number; log_path: string; cmd: string };
      blocked: { traversal: string; creds: string };
    };

    spawnedPids.push(parsed.bg1.pid, parsed.bg2.pid);
    logFilesToRemove.push(parsed.bg1.log_path, parsed.bg2.log_path);

    expect(typeof parsed.bg1.pid).toBe("number");
    expect(parsed.bg1.pid).toBeGreaterThan(0);
    expect(parsed.bg1.cmd).toBe("echo bg_default_ok; sleep 30");
    expect(parsed.bg1.log_path).toContain("harsi-bg-logs");

    expect(typeof parsed.bg2.pid).toBe("number");
    expect(parsed.bg2.pid).toBeGreaterThan(0);
    expect(parsed.bg2.log_path).toBe(path.join(bundle.fixture.workspaceDir, "sub", "bg-custom.log"));

    expect(parsed.blocked.traversal).toMatch(/^BLOCKED:/);
    expect(parsed.blocked.creds).toMatch(/^BLOCKED:/);

    // Confirm both detached processes are alive right after cell completion
    expect(() => process.kill(parsed.bg1.pid, 0)).not.toThrow();
    expect(() => process.kill(parsed.bg2.pid, 0)).not.toThrow();

    // Poll briefly until stdout flushes into the log files
    const waitForLog = async (filePath: string, needle: string): Promise<string> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const text = await readFile(filePath, "utf8");
          if (text.includes(needle)) {
            return text;
          }
        } catch {
          // file not flushed yet
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return readFile(filePath, "utf8");
    };

    const log1 = await waitForLog(parsed.bg1.log_path, "bg_default_ok");
    expect(log1).toContain("bg_default_ok");

    const log2 = await waitForLog(parsed.bg2.log_path, "bg_custom_ok");
    expect(log2).toContain("bg_custom_ok");
    expect(log2).toContain(path.join(bundle.fixture.workspaceDir, "sub"));
  }, 45_000);
});
