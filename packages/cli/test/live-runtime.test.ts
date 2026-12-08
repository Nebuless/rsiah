import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@harsi/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HarsiTuiApp,
  VirtualTerminal,
  bootLiveHarsiHost,
  runCli,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "harsi-test@example.com"], {
    cwd: dir,
  });
  await execFileAsync("git", ["config", "user.name", "Harsi Test"], {
    cwd: dir,
  });
  writeFileSync(path.join(dir, "README.md"), "# live-e2e\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: dir });
}

interface MockOpenAiServer {
  baseUrl: string;
  requestCount: () => number;
  receivedModels: () => string[];
  prompts: string[];
  close: () => Promise<void>;
}

async function startMockOpenAiServer(): Promise<MockOpenAiServer> {
  let requests = 0;
  const modelsSeen: string[] = [];
  const prompts: string[] = [];

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      model?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    requests += 1;
    if (typeof body.model === "string") {
      modelsSeen.push(body.model);
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    prompts.push(...messages.filter(m => m.role === "system" || m.role === "developer").map(m => JSON.stringify(m.content)));
    const hasToolResult = messages.some((m) => m.role === "tool");

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const id = `chatcmpl-mock-${requests}`;
    const created = Math.floor(Date.now() / 1000);
    const model = body.model ?? "mock-model";

    const writeChunk = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    if (!hasToolResult) {
      // Turn 1: emit repl_exec tool call computing 21 * 2
      writeChunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_repl_1",
                  type: "function",
                  function: {
                    name: "repl_exec",
                    arguments: '{"code":"print(21 * 2)"}',
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      writeChunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "tool_calls",
          },
        ],
      });
    } else {
      // Turn 2: emit final assistant text after seeing repl_exec stdout
      writeChunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: "The computed result is 42.",
            },
            finish_reason: null,
          },
        ],
      });
      writeChunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "stop",
          },
        ],
      });
    }

    res.write("data: [DONE]\n\n");
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock OpenAI HTTP server");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requestCount: () => requests,
    receivedModels: () => [...modelsSeen],
    prompts,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Live Interactive Harsi Runtime E2E", () => {
  it("boots full live runtime against custom HTTP OpenAI server, executes repl_exec, renders live in HarsiTuiApp, and disposes cleanly", async () => {
    const server = await startMockOpenAiServer();
    cleanups.push(() => server.close());

    const piHome = await makeTempDir("harsi-live-pi-");
    const workspaceDir = await makeTempDir("harsi-live-ws-");
    await initGitRepo(workspaceDir);

    const customProvidersDir = path.join(
      piHome,
      "harness",
      "providers",
      "better-custom",
    );
    const credsDir = path.join(piHome, "credentials");
    mkdirSync(customProvidersDir, { recursive: true });
    mkdirSync(credsDir, { recursive: true });
    // Intentionally leave models: [] empty to verify dynamic registration of custom.test-live/mock-model
    writeFileSync(
      path.join(customProvidersDir, "custom-providers.json"),
      JSON.stringify(
        {
          version: 1,
          providers: [
            {
              slug: "test-live",
              name: "Test Live Provider",
              protocol: "openai-completions",
              baseUrl: server.baseUrl,
              models: [],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      path.join(credsDir, "custom-providers-auth.json"),
      JSON.stringify(
        {
          "custom.test-live": {
            apiKey: "test-live-key",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const runtime = await bootLiveHarsiHost({
      piHome,
      workspaceDir,
      model: "custom.test-live/mock-model",
      noSandbox: true,
    });
    cleanups.push(() => runtime.dispose());

    const terminal = new VirtualTerminal({ columns: 110, rows: 34 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient: runtime.hostClient,
      conversationId: runtime.conversationId,
      watchConfig: false,
    });

    app.start();
    try {
      const { stdout: harnessHeadSha } = await execFileAsync(
        "git",
        ["rev-parse", "--short", "HEAD"],
        { cwd: path.join(piHome, "harness") },
      );
      const shortHarnessSha = harnessHeadSha.trim().slice(0, 7);
      expect(shortHarnessSha).toMatch(/^[0-9a-f]{7}$/i);

      const initialVisible = terminal.getVisibleText();
      expect(initialVisible).toContain("custom.test-live/mock-model");
      expect(initialVisible).toContain(`harness@${shortHarnessSha}`);
      expect(initialVisible).not.toContain("harness@uncommi");
      expect(initialVisible).toContain("WARN: SANDBOX DISABLED");

      await app.submitInput("Compute 21 * 2 using Python");

      await waitUntil(() => {
        const text = terminal.getVisibleText();
        return (
          text.includes("REPL cell #1: print(21 * 2)") &&
          text.includes("The computed result is 42.")
        );
      });

      const finalVisible = terminal.getVisibleText();
      expect(finalVisible).toContain("REPL cell #1: print(21 * 2)");
      expect(finalVisible).toContain("The computed result is 42.");
      expect(server.requestCount()).toBeGreaterThanOrEqual(2);
      expect(server.receivedModels()).toContain("mock-model");

      // Expand the REPL card to verify real Python stdout ("42") is rendered inside the card
      expect(app.focusLastReplCard()).toBe(true);
      terminal.sendInput("\x12");
      expect(terminal.getVisibleText()).toContain("42");
    } finally {
      app.stop();
    }

    await runtime.dispose();
  }, 25_000);

  it("executes headless --prompt --print through runCli against live local OpenAI-compatible server", async () => {
    const server = await startMockOpenAiServer();
    cleanups.push(() => server.close());

    const piHome = await makeTempDir("harsi-live-print-pi-");
    const workspaceDir = await makeTempDir("harsi-live-print-ws-");
    await initGitRepo(workspaceDir);

    const customProvidersDir = path.join(
      piHome,
      "harness",
      "providers",
      "better-custom",
    );
    const credsDir = path.join(piHome, "credentials");
    mkdirSync(customProvidersDir, { recursive: true });
    mkdirSync(credsDir, { recursive: true });
    writeFileSync(
      path.join(customProvidersDir, "custom-providers.json"),
      JSON.stringify(
        {
          version: 1,
          providers: [
            {
              slug: "test-live",
              name: "Test Live Provider",
              protocol: "openai-completions",
              baseUrl: server.baseUrl,
              models: [],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      path.join(credsDir, "custom-providers-auth.json"),
      JSON.stringify(
        {
          "custom.test-live": {
            apiKey: "test-live-key",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await runCli([
      "--pi-home",
      piHome,
      "--workspace",
      workspaceDir,
      "--model",
      "custom.test-live/hf:thinkingmachines/Inkling-2-Mini",
      "--profile",
      "frontier",
      "--no-sandbox",
      "--prompt",
      "Compute 21 * 2",
      "--print",
    ]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("The computed result is 42.");
    expect(server.receivedModels()).toContain("hf:thinkingmachines/Inkling-2-Mini");
    expect(server.prompts.join("\n")).toContain("Two execution tools — choose freely:");
    expect(server.prompts.join("\n")).not.toContain("Few-shot idioms:");
  }, 25_000);

  it("discovers project and global .agents/skills through bootLiveHarsiHost, autocomplete, and /skills drawer", async () => {
    const piHome = await makeTempDir("harsi-live-skills-pi-");
    const workspaceDir = await makeTempDir("harsi-live-skills-ws-");
    const agentsHome = await makeTempDir("harsi-live-skills-agents-");
    await initGitRepo(workspaceDir);

    mkdirSync(path.join(workspaceDir, ".agents", "skills", "proj-agent-skill"), {
      recursive: true,
    });
    writeFileSync(
      path.join(workspaceDir, ".agents", "skills", "proj-agent-skill", "SKILL.md"),
      "---\nname: Project Agent Skill\ndescription: From repo .agents/skills\n---\n# Project Agent Skill\n",
      "utf8",
    );

    mkdirSync(path.join(agentsHome, "skills", "global-agent-skill"), {
      recursive: true,
    });
    writeFileSync(
      path.join(agentsHome, "skills", "global-agent-skill", "SKILL.md"),
      "---\nname: Global Agent Skill\ndescription: From global ~/.agents/skills\n---\n# Global Agent Skill\n",
      "utf8",
    );

    const live = await bootLiveHarsiHost({
      piHome,
      workspaceDir,
      agentsHome,
      noSandbox: true,
    });
    cleanups.push(() => live.dispose());

    const idx = await live.hostClient.getAutocompleteIndex();
    expect(idx.skills).toContain("proj-agent-skill");
    expect(idx.skills).toContain("global-agent-skill");

    const terminal = new VirtualTerminal({ columns: 110, rows: 34 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient: live.hostClient,
      conversationId: live.conversationId,
      watchConfig: false,
    });
    app.start();
    try {
      await app.refreshAutocompleteIndex();
      const acItems = app.autocomplete.queryPrefix("/skill:");
      expect(acItems.find((i) => i.value === "/skill:proj-agent-skill")?.description).toContain("[P]");
      expect(acItems.find((i) => i.value === "/skill:global-agent-skill")?.description).toContain("[G]");

      await app.submitInput("/skills");
      await waitUntil(() => {
        const text = terminal.getVisibleText();
        return (
          text.includes("/skill:proj-agent-skill") &&
          text.includes("/skill:global-agent-skill")
        );
      });
      const drawerRendered = terminal.getVisibleText();
      expect(drawerRendered).toContain("[P]");
      expect(drawerRendered).toContain("[G]");

      const previewRes = await app.submitInput("/skills preview proj-agent-skill");
      expect(previewRes.ok).toBe(true);
      expect((previewRes.data as { source?: string; content?: string })?.source).toBe("project");
      expect((previewRes.data as { content?: string })?.content).toContain("# Project Agent Skill");
    } finally {
      app.stop();
    }
  });

  it("starts a fresh conversation by default while carrying over model/reasoning prefs, and resumes with resume:true", async () => {
    const tempRoot = await makeTempDir("harsi-fresh-vs-resume-");
    const piHome = path.join(tempRoot, "pi-home");
    const workspaceDir = path.join(tempRoot, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    const first = await bootLiveHarsiHost({
      piHome,
      workspaceDir,
      noSandbox: true,
      autoInstallVenv: false,
      thinkingLevel: "high",
    });
    const firstConvId = first.conversationId;
    await first.dispose();

    // Second launch without resume starts a fresh conversation ID and carries over thinkingLevel
    const second = await bootLiveHarsiHost({
      piHome,
      workspaceDir,
      noSandbox: true,
      autoInstallVenv: false,
    });
    const secondConvId = second.conversationId;
    expect(secondConvId).not.toBe(firstConvId);
    const secondConv = await second.harness.conversation(
      secondConvId,
      BACKGROUND_CONTEXT,
    );
    const secondAgent = await secondConv?.agent(BACKGROUND_CONTEXT);
    expect(secondAgent?.thinkingLevel).toBe("high");
    await second.dispose();

    // Third launch with resume:true (-r) reopens the previous (second) conversation ID
    const resumed = await bootLiveHarsiHost({
      piHome,
      workspaceDir,
      noSandbox: true,
      autoInstallVenv: false,
      resume: true,
    });
    expect(resumed.conversationId).toBe(secondConvId);
    await resumed.dispose();
  });
});
