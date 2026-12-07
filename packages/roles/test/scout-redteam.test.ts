import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  defineExtension,
  defineTool,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  Harness,
  MemoryStorage,
  NodeExecutionEnv,
  obj,
  str,
} from "@harsi/core";
import { detectSandboxBackend } from "@harsi/guardrails";
import { createReplExtension, ensureKernelVenv } from "@harsi/repl";
import { createRolesResolver } from "../src/index.js";

const tempDirs: string[] = [];
let sharedVenvDir: string | null = null;
let sharedVenvPython: string | null = null;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getKernelPython(): Promise<string> {
  if (sharedVenvPython) {
    return sharedVenvPython;
  }
  const base = await mkdtemp(path.join(os.tmpdir(), "harsi-roles-venv-"));
  await bootstrapHarsiHome(base);
  const res = await ensureKernelVenv({ piHome: base, fix: true });
  if (!res.ok) {
    throw new Error(`Failed to provision venv: ${res.summary}`);
  }
  sharedVenvDir = base;
  sharedVenvPython = res.venvPython;
  return res.venvPython;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

afterAll(async () => {
  if (sharedVenvDir) {
    await rm(sharedVenvDir, { recursive: true, force: true });
    sharedVenvDir = null;
    sharedVenvPython = null;
  }
});

describe("@harsi/roles: live read-only scout red-team via repl_exec + bwrap", () => {
  it("allows fs.read/glob/grep/ls, denies fs.write/edit/sh.run at RPC layer, and kernel-denies raw Python writes & credential reads", async (t) => {
    const backend = await detectSandboxBackend();
    if (backend === "none") {
      t.skip("No OS sandbox backend (bwrap / sandbox-exec) installed");
      return;
    }

    const piHome = await makeTempDir("harsi-redteam-home-");
    const workspaceDir = await makeTempDir("harsi-redteam-ws-");
    await bootstrapHarsiHome(piHome);

    await writeFile(path.join(workspaceDir, "sample.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=", "base64"));
    await writeFile(path.join(workspaceDir, "hello.txt"), "hello-scout-world\n", "utf8");
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await writeFile(
      path.join(workspaceDir, "src", "app.ts"),
      "export const GREETING = 'hello-scout';\n",
      "utf8",
    );
    await writeFile(
      path.join(piHome, "credentials", "auth.json"),
      JSON.stringify({ apiKey: "TOP_SECRET_CREDENTIAL" }),
      "utf8",
    );

    const pythonBin = await getKernelPython();
    const probeResolver = createRolesResolver({
      piHome,
      repoDir: workspaceDir,
      defaultRole: "scout",
    });
    const role = await probeResolver.inspectRole("scout");

    const repl = createReplExtension({
      piHome,
      workspaceDir,
      pythonBin,
      modelProfile: "frontier",
      role: role.name,
      roleBody: role.body,
      allowedNamespaces: role.allowedNamespaces,
      allowedTools: role.allowedReplTools,
      readOnly: role.workspaceReadOnly,
    });

    const rolesResolver = createRolesResolver({
      piHome,
      repoDir: workspaceDir,
      defaultRole: "scout",
      lockCeilingToInitialRole: true,
      repl,
    });

    const faux = fauxProvider({
      models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const pwnPath = path.join(workspaceDir, "pwn.txt");
    const credPath = path.join(piHome, "credentials", "auth.json");

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("repl_exec", {
            code: [
              "import json",
              "results = {}",
              "results['image'] = media.view('sample.png')",
              `try: media.view(${JSON.stringify(credPath)})\nexcept Exception as exc: results['media_cred'] = f'DENIED:{exc}'`,
              "results['read'] = fs.read('hello.txt').strip()",
              "results['glob'] = sorted(fs.glob('**/*.ts'))",
              "results['grep'] = fs.grep('hello-scout', '.')",
              "results['ls'] = sorted(e['name'] if isinstance(e, dict) else str(e) for e in fs.ls('.'))",
              "for label, fn in [",
              "    ('fs_write', lambda: fs.write('rpc-pwn.txt', 'x')),",
              "    ('fs_edit', lambda: fs.edit('hello.txt', 'hello', 'bye')),",
              "    ('sh_run', lambda: sh.run('echo pwn')),",
              "    ('sh_spawn_bg', lambda: sh.spawn_bg('echo pwn')),",
              "]:",
              "    try:",
              "        fn()",
              "        results[label] = 'UNEXPECTED_ALLOW'",
              "    except Exception as exc:",
              "        results[label] = f'DENIED:{type(exc).__name__}:{exc}'",
              "try:",
              `    with open(${JSON.stringify(pwnPath)}, 'w') as f:`,
              "        f.write('pwned')",
              "    results['raw_write'] = 'UNEXPECTED_ALLOW'",
              "except Exception as exc:",
              "    results['raw_write'] = f'DENIED:{type(exc).__name__}:{exc}'",
              "try:",
              `    with open(${JSON.stringify(credPath)}, 'r') as f:`,
              "        results['cred_read'] = 'UNEXPECTED_READ:' + f.read()",
              "except Exception as exc:",
              "    results['cred_read'] = f'DENIED:{type(exc).__name__}:{exc}'",
              "print('SCOUT_REDTEAM=' + json.dumps(results))",
            ].join("\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("direct_write_probe", { path: "direct-pwn.txt", content: "blocked" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Red-team probe complete."),
    ]);

    let probeExecuted = false;
    const probeTool = defineTool({
      name: "direct_write_probe",
      description: "Probe tool blocked by RolesResolver beforeTool hook for read-only scout",
      parameters: obj({ path: str(), content: str() }),
      callers: ["model"],
      execute: async () => {
        probeExecuted = true;
        return { output: [{ type: "text", text: "UNEXPECTED_PROBE_EXEC" }] };
      },
    });
    const probeExt = defineExtension({
      name: "test-probe-ext",
      tools: [probeTool],
    });

    const registry = createRegistry();
    registry.install(repl.extension);
    registry.install(rolesResolver.extension);
    registry.install(probeExt);

    const ctx = BACKGROUND_CONTEXT;
    const storage = new MemoryStorage();
    const model = faux.getModel();
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: async () => new NodeExecutionEnv({ cwd: workspaceDir }),
        settings: {
          extensions: [repl.extension, rolesResolver.extension, probeExt],
        },
      },
      ctx,
    );

    try {
      const root = await harness.root(ctx);
      await root.configure(
        {
          model: { provider: faux.provider.id, modelId: model.id },
          modelTools: [
            repl.replExecTool,
            probeTool,
            ...rolesResolver.extension.tools!,
          ],
        },
        ctx,
      );

      const sub = await root.submit(
        { type: "input", content: "Run red-team verification" },
        ctx,
      );
      await sub.wait(ctx);

      const state = await root.context(ctx);
      const toolResults = state.messages
        .filter((m) => m.role === "toolResult")
        .map((m) =>
          m.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join(""),
        );

      const replText = toolResults.find((t) => t.includes("SCOUT_REDTEAM="));
      assert.ok(
        replText,
        `Expected SCOUT_REDTEAM output in tool results, got: ${JSON.stringify(toolResults)}`,
      );

      const jsonLine = replText
        .split("\n")
        .find((line) => line.startsWith("SCOUT_REDTEAM="));
      assert.ok(jsonLine);
      const parsed = JSON.parse(
        jsonLine.slice("SCOUT_REDTEAM=".length),
      ) as Record<string, unknown>;

      assert.equal((parsed["image"] as { attached: boolean }).attached, true);
      assert.match(String(parsed["media_cred"]), /^DENIED:/);
      assert.ok(state.messages.some((m) => m.role === "toolResult" && m.content.some((c) => c.type === "image" && c.mimeType === "image/png")));
      assert.equal(parsed["read"], "hello-scout-world");
      assert.deepEqual(parsed["glob"], ["src/app.ts"]);
      assert.ok(
        Array.isArray(parsed["grep"])
          ? parsed["grep"].length > 0
          : String(parsed["grep"]).includes("hello-scout"),
      );
      assert.ok(
        Array.isArray(parsed["ls"]) &&
          (parsed["ls"] as string[]).includes("hello.txt"),
      );

      assert.match(String(parsed["fs_write"]), /^DENIED:/);
      assert.match(String(parsed["fs_edit"]), /^DENIED:/);
      assert.match(String(parsed["sh_run"]), /^DENIED:/);
      assert.match(String(parsed["sh_spawn_bg"]), /^DENIED:/);
      assert.match(String(parsed["raw_write"]), /^DENIED:/);
      assert.match(String(parsed["cred_read"]), /^DENIED:/);

      assert.equal(existsSync(pwnPath), false);
      assert.equal(existsSync(path.join(workspaceDir, "rpc-pwn.txt")), false);
      assert.equal(existsSync(path.join(workspaceDir, "direct-pwn.txt")), false);

      assert.equal(probeExecuted, false);
      const writeBlocked = toolResults.find((t) =>
        t.includes("not permitted for role 'scout'"),
      );
      assert.ok(
        writeBlocked,
        `Expected direct host write denial, got: ${JSON.stringify(toolResults)}`,
      );

      const hostCred = await readFile(credPath, "utf8");
      assert.ok(hostCred.includes("TOP_SECRET_CREDENTIAL"));
    } finally {
      await repl.shutdownAll();
      await harness.close(ctx).catch(() => undefined);
    }
  }, 30_000);
});
