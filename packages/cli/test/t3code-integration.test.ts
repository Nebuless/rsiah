import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type {
  ConversationId,
  HarsiHostClient,
  HostConversationUpdate,
  HostTaskGraphSnapshot,
  WatchEnd,
} from "@harsi/core";
import { runCli } from "../src/main.js";

function createMockRuntime() {
  let convListener: ((u: HostConversationUpdate) => void) | undefined;
  let graphListener: ((g: HostTaskGraphSnapshot) => void) | undefined;
  const resolvedCheckpoints: { runId: string; stepKey: string; decision: string }[] = [];
  const convId = 1 as ConversationId;

  const hostClient: HarsiHostClient = {
    async listSessions() {
      return [{ id: convId, active: true, messageCount: 2, preview: "T3 Code session" }];
    },
    async createNewSession() {
      return { conversationId: convId };
    },
    async switchSession(id) {
      return { conversationId: id };
    },
    watchConversation(_id, onUpdate) {
      convListener = onUpdate;
      return { value: { conversationId: convId, entries: [], nestedTools: [] }, start() {}, closed: Promise.resolve(undefined as unknown as WatchEnd), async stop() { return undefined as unknown as WatchEnd; } };
    },
    watchTaskGraph(onUpdate) {
      graphListener = onUpdate;
      return { value: { nodes: [] }, start() {}, closed: Promise.resolve(undefined as unknown as WatchEnd), async stop() { return undefined as unknown as WatchEnd; } };
    },
    watchStatus() {
      return {
        value: {
          role: "developer",
          model: "openai/gpt-5.4",
          modelProfile: "frontier",
          thinkingLevel: "medium",
          harnessSha: "abc123",
          sessionOverlayCount: 0,
          sandboxMode: "enforced",
          rsiPaused: false,
          usageUsd: 0,
          contextTokens: 100,
          diagnostics: [],
        },
        start() {}, closed: Promise.resolve(undefined as unknown as WatchEnd), async stop() { return undefined as unknown as WatchEnd; },
      };
    },
    async submitPrompt(rawInput) {
      convListener?.({
        conversationId: convId,
        entries: [],
        thinkingSummary: "Checking workspace",
        streamingText: "Working on ",
        isWorking: true,
        nestedTools: [{ callId: "t1", name: "bash", status: "running" }],
      });
      graphListener?.({
        nodes: [{
          id: "cp-1",
          kind: "checkpoint",
          label: "Approve Tier 2 edit",
          status: "waiting_checkpoint",
          startedAt: Date.now(),
          metadata: { runId: "run-1", stepKey: "step-1" },
        }],
      });
      await new Promise((r) => setTimeout(r, 25));
      convListener?.({
        conversationId: convId,
        entries: [],
        streamingText: `Working on ${rawInput}`,
        isWorking: false,
        nestedTools: [{ callId: "t1", name: "bash", status: "completed" }],
      });
    },
    async switchModel() {},
    async switchRole() {},
    async resolveCheckpoint(runId, stepKey, decision) {
      resolvedCheckpoints.push({ runId, stepKey, decision });
    },
    async steerSubagent() {},
    async stopSubagent() {},
    async retrySubagent() {},
    async getHarnessDiff() { return ""; },
    async undoLastHarnessEdit() {},
    async setRsiPaused() {},
    async previewContext() {
      return { conversationId: convId, sections: [], cacheBoundarySectionIndex: 0, totalTokens: 0 };
    },
    async listSimRecords() { return []; },
    async getAutocompleteIndex() {
      return {
        commands: ["/model", "/role"],
        workflows: [],
        skills: ["t3code-orchestration"],
        roles: ["developer", "reviewer"],
        workspaceFiles: [],
        engramTopics: [],
      };
    },
    async manageCustomProviders() { return {}; },
    async manageSkills() { return {}; },
    async runOAuthLogin() {},
  };

  return {
    resolvedCheckpoints,
    runtime: {
      piHome: "/tmp/pi",
      workspaceDir: "/tmp/ws",
      sessionDbPath: "/tmp/pi/sessions/harsi.sqlite",
      conversationId: convId,
      hostClient,
      async dispose() {},
    },
  };
}

describe("T3 Code CLI integration", () => {
  it("runs `harsi acp` end-to-end with streaming updates and checkpoint permission bridging", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const frames: Record<string, unknown>[] = [];
    let buf = "";
    const send = (msg: unknown) => input.write(`${JSON.stringify(msg)}\n`);

    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        frames.push(msg);
        if (msg.method === "session/request_permission") {
          send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
        }
      }
    });

    const mock = createMockRuntime();
    const cliPromise = runCli(["acp"], {
      acpInput: input,
      acpOutput: output,
      bootRuntime: async () => mock.runtime,
    });

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp/ws" } });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "1", prompt: [{ type: "text", text: "patch auth" }] },
    });
    send({ jsonrpc: "2.0", id: 4, method: "session/list" });
    await new Promise((r) => setTimeout(r, 60));
    input.end();
    const res = await cliPromise;

    expect(res.exitCode).toBe(0);
    expect(mock.resolvedCheckpoints).toEqual([{ runId: "run-1", stepKey: "step-1", decision: "approve" }]);
    const cmdUpdate = frames.find(
      (f) => f.method === "session/update" && (f.params as { update: { sessionUpdate: string } }).update.sessionUpdate === "available_commands_update",
    );
    const cmds = ((cmdUpdate?.params as { update: { availableCommands: { name: string }[] } }).update.availableCommands).map((c) => c.name);
    expect(cmds).toContain("$t3code-orchestration");
  });

  it("outputs T3 Code Local ACP configuration via `harsi integrations t3code --json`", async () => {
    const res = await runCli(["integrations", "t3code", "--json"]);
    expect(res.exitCode).toBe(0);
    const cfg = JSON.parse(res.stdout) as { command: string; args: string[]; protocol: string; skillName: string };
    expect(cfg.command).toBe("harsi");
    expect(cfg.args).toEqual(["acp"]);
    expect(cfg.protocol).toBe("acp-v1");
    expect(cfg.skillName).toBe("t3code-orchestration");
  });
});
