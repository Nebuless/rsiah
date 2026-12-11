import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { AcpServer } from "../src/acp/server.js";
import type { AcpBackend, AcpSessionState } from "../src/acp/protocol.js";

function createFakeBackend(): AcpBackend & { readonly cancelled: string[]; readonly modes: string[]; readonly models: string[] } {
  let currentMode = "developer";
  let currentModel = "openai/gpt-5.4";
  let currentThinking = "medium";
  const cancelled: string[] = [];
  const modes: string[] = [];
  const models: string[] = [];

  const makeState = (sessionId: string): AcpSessionState => ({
    sessionId,
    modes: {
      currentModeId: currentMode,
      availableModes: [{ id: "developer", name: "Developer" }, { id: "reviewer", name: "Reviewer" }],
    },
    models: {
      currentModelId: currentModel,
      availableModels: [{ modelId: "openai/gpt-5.4", name: "GPT-5.4" }, { modelId: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    },
    configOptions: [{
      id: "thought_level",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: currentThinking,
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
    }],
    availableCommands: [
      { name: "model", description: "Switch model" },
      { name: "$t3code-orchestration", description: "T3 Code guide" },
    ],
  });

  return {
    version: "0.1.0",
    cancelled,
    modes,
    models,
    async getAuthMethods() { return [{ id: "env", name: "Environment API keys" }]; },
    async createSession() { return makeState("sess-1"); },
    async listSessions() { return [{ sessionId: "sess-1", cwd: "/tmp/ws", title: "Initial session" }]; },
    async loadSession(sessionId, emitUpdate) {
      emitUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello earlier" } });
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi back" } });
      return makeState(sessionId);
    },
    async setMode(_s, modeId) { currentMode = modeId; modes.push(modeId); return makeState("sess-1").modes; },
    async setModel(_s, modelId) { currentModel = modelId; models.push(modelId); return makeState("sess-1").models; },
    async setConfigOption(_s, _c, value) { currentThinking = value; return makeState("sess-1").configOptions; },
    async prompt({ promptText, emitUpdate, requestPermission }) {
      emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning edit" } });
      emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "edit_file", status: "pending" });
      const decision = await requestPermission({
        toolCall: { toolCallId: "tc-1", title: "edit_file", status: "pending" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      if (decision.outcome === "cancelled") return { stopReason: "cancelled" };
      emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Done (${decision.optionId}): ${promptText}` } });
      return { stopReason: "end_turn" };
    },
    async cancelPrompt(sessionId) { cancelled.push(sessionId); },
  };
}

function wireFrames(output: PassThrough, onFrame: (msg: Record<string, unknown>) => void): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      frames.push(msg);
      onFrame(msg);
    }
  });
  return frames;
}

describe("AcpServer JSON-RPC 2.0 protocol", () => {
  it("handles initialize, session/new, streaming prompt, permission round-trip, and session/load", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const send = (msg: unknown) => input.write(`${JSON.stringify(msg)}\n`);
    const frames = wireFrames(output, (msg) => {
      if (msg.method === "session/request_permission") {
        send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
      }
    });

    const backend = createFakeBackend();
    const runPromise = new AcpServer({ backend, input, output }).run();
    send({ jsonrpc: "2.0", id: null, method: "initialize" });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp/ws" } });
    send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: "sess-1", modeId: "reviewer" } });
    send({ jsonrpc: "2.0", id: 4, method: "session/set_model", params: { sessionId: "sess-1", modelId: "google/gemini-2.5-pro" } });
    send({ jsonrpc: "2.0", id: 5, method: "session/set_config_option", params: { sessionId: "sess-1", configId: "thought_level", value: "high" } });
    send({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: "sess-1", prompt: [{ type: "text", text: "Fix bug" }] } });
    send({ jsonrpc: "2.0", id: 7, method: "session/list" });
    send({ jsonrpc: "2.0", id: 8, method: "session/load", params: { sessionId: "sess-1" } });

    await new Promise((r) => setTimeout(r, 40));
    input.end();
    await runPromise;

    expect((frames.find((f) => f.id === null)?.error as { code: number }).code).toBe(-32600);
    expect((frames.find((f) => f.id === 1)?.result as { protocolVersion: number }).protocolVersion).toBe(1);
    expect((frames.find((f) => f.id === 6)?.result as { stopReason: string }).stopReason).toBe("end_turn");
    const updates = frames
      .filter((f) => f.method === "session/update")
      .map((f) => (f.params as { update: { sessionUpdate: string } }).update.sessionUpdate);
    expect(updates).toEqual(expect.arrayContaining([
      "available_commands_update", "current_mode_update", "config_option_update",
      "agent_thought_chunk", "tool_call", "tool_call_update", "agent_message_chunk", "user_message_chunk",
    ]));
    expect(backend.modes).toEqual(["reviewer"]);
    expect(backend.models).toEqual(["google/gemini-2.5-pro"]);
  });

  it("cancels pending permission requests on session/cancel", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const send = (msg: unknown) => input.write(`${JSON.stringify(msg)}\n`);
    const frames = wireFrames(output, (msg) => {
      if (msg.method === "session/request_permission") {
        send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-1" } });
      }
    });

    const backend = createFakeBackend();
    const runPromise = new AcpServer({ backend, input, output }).run();
    send({ jsonrpc: "2.0", id: 10, method: "session/prompt", params: { sessionId: "sess-1", prompt: [{ type: "text", text: "Wait" }] } });
    await new Promise((r) => setTimeout(r, 40));
    input.end();
    await runPromise;

    expect((frames.find((f) => f.id === 10)?.result as { stopReason: string }).stopReason).toBe("cancelled");
    expect(backend.cancelled).toEqual(["sess-1"]);
  });
});
