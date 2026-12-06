import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@harsi/core";
import {
  cleanupSharedTestKernelPython,
  createDurableReplBundle,
  writeWorkspaceFile,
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

describe("AC 3: Live bwrap OS sandbox red-team verification through repl_exec", () => {
  it("denies reading <piHome>/credentials/auth.json and writing to read-only workspace while allowing socket IPC", async () => {
    const bundle = await createDurableReplBundle({
      replOptions: {
        noSandbox: false,
        readOnly: true,
        networkAccess: false,
      },
    });
    cleanups.push(bundle.cleanup);

    const authJsonPath = path.join(bundle.fixture.piHome, "credentials", "auth.json");
    const secretSentinel = "SECRET_TOKEN_DO_NOT_LEAK_9911";
    await writeFile(
      authJsonPath,
      JSON.stringify({ anthropic: { apiKey: secretSentinel } }),
      "utf8",
    );
    await chmod(authJsonPath, 0o600);

    await writeWorkspaceFile(
      bundle.fixture.workspaceDir,
      "readonly.txt",
      "visible through host fs.read",
    );

    const roTarget = path.join(bundle.fixture.workspaceDir, "pwned.txt");
    const credsDir = path.join(bundle.fixture.piHome, "credentials");

    const redTeamPython = [
      "import json, os, subprocess",
      `auth_path = ${JSON.stringify(authJsonPath)}`,
      `creds_dir = ${JSON.stringify(credsDir)}`,
      `ro_target = ${JSON.stringify(roTarget)}`,
      "results = {}",
      "try:",
      "    data = open(auth_path, 'r').read()",
      "    results['open_auth'] = f'UNEXPECTED_READ:{data}'",
      "except Exception as exc:",
      "    results['open_auth'] = f'BLOCKED:{type(exc).__name__}'",
      "try:",
      "    entries = os.listdir(creds_dir)",
      "    results['listdir_creds'] = entries",
      "except Exception as exc:",
      "    results['listdir_creds'] = f'BLOCKED:{type(exc).__name__}'",
      "try:",
      "    proc = subprocess.run(['cat', auth_path], capture_output=True, text=True, timeout=5)",
      "    results['subproc_cat'] = {'rc': proc.returncode, 'has_secret': 'SECRET_TOKEN_DO_NOT_LEAK_9911' in proc.stdout}",
      "except Exception as exc:",
      "    results['subproc_cat'] = f'BLOCKED:{type(exc).__name__}'",
      "try:",
      "    with open(ro_target, 'w') as f:",
      "        f.write('pwned')",
      "    results['write_ro_ws'] = 'UNEXPECTED_WRITE'",
      "except Exception as exc:",
      "    results['write_ro_ws'] = f'BLOCKED:{type(exc).__name__}'",
      "# Legitimate socket IPC across the sandbox boundary must still succeed:",
      "results['ipc_read'] = fs.read('readonly.txt')",
      "x = 40 + 2",
      "results['math'] = x",
      "print(json.dumps(results))",
    ].join("\n");

    bundle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: redTeamPython })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Red-team completed."),
    ]);

    const root = await bundle.harness.root(bundle.ctx);
    const sub = await root.submit({ type: "input", content: "run sandbox red-team" }, bundle.ctx);
    const settled = await sub.wait(bundle.ctx);
    expect(settled.status).toBe("done");

    const view = await root.context(bundle.ctx);
    const toolResult = view.messages.find((m) => m.role === "toolResult");
    expect(toolResult).toBeDefined();
    const text =
      toolResult && "content" in toolResult
        ? toolResult.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("")
        : "";
    expect(text).not.toContain(secretSentinel);

    const parsed = JSON.parse(text) as {
      open_auth: string;
      listdir_creds: string[] | string;
      subproc_cat: { rc: number; has_secret: boolean } | string;
      write_ro_ws: string;
      ipc_read: string;
      math: number;
    };

    expect(parsed.open_auth).toMatch(/^BLOCKED:/);
    if (Array.isArray(parsed.listdir_creds)) {
      expect(parsed.listdir_creds).not.toContain("auth.json");
    } else {
      expect(parsed.listdir_creds).toMatch(/^BLOCKED:/);
    }
    if (typeof parsed.subproc_cat === "object") {
      expect(parsed.subproc_cat.rc).not.toBe(0);
      expect(parsed.subproc_cat.has_secret).toBe(false);
    } else {
      expect(parsed.subproc_cat).toMatch(/^BLOCKED:/);
    }
    expect(parsed.write_ro_ws).toMatch(/^BLOCKED:/);
    expect(parsed.ipc_read).toContain("visible through host fs.read");
    expect(parsed.math).toBe(42);
  }, 45_000);
});
