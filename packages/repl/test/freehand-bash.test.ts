import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createFauxModels,
  createRegistry,
  fauxAssistantMessage,
  fauxToolCall,
  Harness,
  NodeExecutionEnv,
  openNodeSqliteStorage,
  type JsonObject,
} from "@harsi/core";
import { createFreehandBashTool, createReplExtension, truncateMiddle } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function firstText(output: readonly { readonly type: string; readonly text?: string }[] | undefined): string {
  const part = output?.[0];
  return part && part.type === "text" && typeof part.text === "string" ? part.text : "";
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("FreeHand bash tool (dual repl_exec + bash execution)", () => {
  it("executes bash -lc commands with combined output, exit code, and elapsed time", async () => {
    const root = await makeTempDir("harsi-fh-bash-");
    const piHome = path.join(root, "pi-home");
    const workspaceDir = path.join(root, "workspace");

    const bashTool = createFreehandBashTool({ piHome, workspaceDir });
    expect(bashTool.name).toBe("bash");
    expect(bashTool.callers).toEqual(["model"]);

    const apiStub = {
      conversationId: 42,
      env: { id: "node-local", cwd: workspaceDir },
    };

    const okRes = await bashTool.execute(
      { command: "echo hello-out; echo hello-err >&2" } as JsonObject,
      apiStub as never,
      BACKGROUND_CONTEXT,
    );
    expect(okRes.isError).toBe(false);
    const okText = firstText(okRes.output);
    expect(okText).toContain("hello-out");
    expect(okText).toContain("hello-err");
    expect(okText).toMatch(/\[exit 0, \d+\.\ds\]$/);

    const details = okRes.details as Record<string, unknown>;
    expect(details.exitCode).toBe(0);
    expect(details.killed).toBe(false);
    expect(typeof details.fullOutputPath).toBe("string");
    const saved = await readFile(String(details.fullOutputPath), "utf8");
    expect(saved).toContain("$ echo hello-out; echo hello-err >&2\n");
    expect(saved).toContain("hello-out");

    const failRes = await bashTool.execute(
      { command: "echo boom >&2; exit 7" } as JsonObject,
      apiStub as never,
      BACKGROUND_CONTEXT,
    );
    expect(failRes.isError).toBe(true);
    const failText = firstText(failRes.output);
    expect(failText).toContain("boom");
    expect(failText).toMatch(/\[exit 7, \d+\.\ds\]$/);
  });

  it("kills the entire process group after timeout_s and reports timeout tail", async () => {
    const root = await makeTempDir("harsi-fh-timeout-");
    const piHome = path.join(root, "pi-home");
    const workspaceDir = path.join(root, "workspace");

    const bashTool = createFreehandBashTool({ piHome, workspaceDir });
    const apiStub = {
      conversationId: 43,
      env: { id: "node-local", cwd: workspaceDir },
    };

    const res = await bashTool.execute(
      { command: "sleep 30", timeout_s: 1 } as JsonObject,
      apiStub as never,
      BACKGROUND_CONTEXT,
    );
    expect(res.isError).toBe(true);
    const text = firstText(res.output);
    expect(text).toContain("[killed after 1s timeout]");
    expect((res.details as Record<string, unknown>).killed).toBe(true);
  }, 15_000);

  it("middle-truncates long output and preserves full output on disk", async () => {
    const root = await makeTempDir("harsi-fh-trunc-");
    const piHome = path.join(root, "pi-home");
    const workspaceDir = path.join(root, "workspace");

    const bashTool = createFreehandBashTool({
      piHome,
      workspaceDir,
      maxOutputChars: 120,
    });
    const apiStub = {
      conversationId: 44,
      env: { id: "node-local", cwd: workspaceDir },
    };

    const res = await bashTool.execute(
      { command: "python3 -c 'print(\"A\"*100 + \"MID\"*80 + \"Z\"*100)'" } as JsonObject,
      apiStub as never,
      BACKGROUND_CONTEXT,
    );
    expect(res.isError).toBe(false);
    const text = firstText(res.output);
    expect(text).toContain("chars truncated; full output:");
    expect(text.startsWith("A".repeat(40))).toBe(true);
    expect(text).toContain("Z".repeat(40));

    const details = res.details as Record<string, unknown>;
    expect(details.truncated).toBe(true);
    const fullDisk = await readFile(String(details.fullOutputPath), "utf8");
    expect(fullDisk).toContain("MID".repeat(80));
  });

  it("enforces harsi command guardrails against credentials and SIM paths", async () => {
    const root = await makeTempDir("harsi-fh-guard-");
    const piHome = path.join(root, "pi-home");
    const workspaceDir = path.join(root, "workspace");

    const bashTool = createFreehandBashTool({ piHome, workspaceDir });
    const apiStub = {
      conversationId: 45,
      env: { id: "node-local", cwd: workspaceDir },
    };

    await expect(
      bashTool.execute(
        { command: `cat ${piHome}/credentials/auth.json` } as JsonObject,
        apiStub as never,
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow();

    await expect(
      bashTool.execute(
        { command: `cat ${piHome}/harness/sim/sim-log.jsonl` } as JsonObject,
        apiStub as never,
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow();
  });

  it("lets the LLM choose between bash and repl_exec in the same conversation", async () => {
    const root = await makeTempDir("harsi-fh-dual-");
    const piHome = path.join(root, "pi-home");
    const workspaceDir = path.join(root, "workspace");
    await bootstrapHarsiHome(piHome);

    const { faux, models } = createFauxModels();
    const model = faux.getModel();

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "printf 'from-freehand-bash'" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Completed via FreeHand bash tool."),
    ]);

    const repl = createReplExtension({
      piHome,
      workspaceDir,
      modelProfile: "frontier",
    });

    const registry = createRegistry();
    registry.install(repl.extension);
    const storage = await openNodeSqliteStorage(path.join(root, "session.sqlite"));
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: () => new NodeExecutionEnv({ cwd: workspaceDir }),
      },
      BACKGROUND_CONTEXT,
    );

    try {
      const conv = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          cwd: workspaceDir,
          modelTools: [repl.replExecTool, repl.bashTool],
        },
      });
      const agent = await conv.agent(BACKGROUND_CONTEXT);
      expect(agent.tools.map((t) => t.name)).toEqual(["repl_exec", "bash"]);

      harness.resume();
      const sub = await conv.submit(
        { type: "input", content: [{ type: "text", text: "Run a quick bash command" }] },
        BACKGROUND_CONTEXT,
      );
      const outcome = await sub.wait(BACKGROUND_CONTEXT);
      expect(outcome.status).toBe("done");

      const view = await conv.context(BACKGROUND_CONTEXT);
      const toolResult = view.messages.find(
        (m) => m.role === "toolResult" && m.toolName === "bash",
      );
      expect(toolResult).toBeDefined();
      const resultText =
        toolResult && toolResult.role === "toolResult"
          ? toolResult.content
              .filter(
                (p): p is { readonly type: "text"; readonly text: string } =>
                  p.type === "text",
              )
              .map((p) => p.text)
              .join("")
          : "";
      expect(resultText).toContain("from-freehand-bash");
      expect(resultText).toMatch(/\[exit 0, \d+\.\ds\]$/);
    } finally {
      await repl.shutdownAll();
      await harness.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT);
    }
  });

  it("truncateMiddle preserves head and tail symmetrically", () => {
    const res = truncateMiddle("0123456789abcdefghij", 10, "/tmp/out.txt");
    expect(res.truncated).toBe(true);
    expect(res.text).toBe("01234\n…[10 chars truncated; full output: /tmp/out.txt]…\nfghij");
  });
});
