import {
  MODEL_THINKING_LEVELS,
  type ConversationId,
  type HarsiHostClient,
  type HostConversationUpdate,
  type HostTaskGraphSnapshot,
  type Message,
  type ModelThinkingLevel,
} from "@harsi/core";
import { bootLiveHarsiHost, type LiveHarsiHostOptions, type LiveHarsiHostRuntime } from "../live-runtime.js";
import type {
  AcpAvailableCommand,
  AcpBackend,
  AcpConfigOption,
  AcpPromptContext,
  AcpSessionModeState,
  AcpSessionModelState,
  AcpSessionState,
  AcpSessionSummary,
  AcpSessionUpdate,
  AcpStopReason,
} from "./protocol.js";

type BootedRuntime = Pick<
  LiveHarsiHostRuntime,
  "piHome" | "workspaceDir" | "sessionDbPath" | "conversationId" | "hostClient" | "dispose"
>;

export interface HarsiAcpBackendOptions {
  readonly version?: string;
  readonly piHome?: string;
  readonly workspaceDir?: string;
  readonly model?: string;
  readonly role?: string;
  readonly noSandbox?: boolean;
  readonly bootRuntime?: (options: LiveHarsiHostOptions) => Promise<BootedRuntime>;
}

const DEFAULT_ROLES = ["default", "developer", "reviewer", "scout", "researcher", "oracle"];

function extractMessageText(message: Message | undefined): string {
  if (!message) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function createHarsiAcpBackend(options: HarsiAcpBackendOptions = {}): AcpBackend {
  const boot = options.bootRuntime ?? bootLiveHarsiHost;
  let runtime: BootedRuntime | undefined;
  let activeCwd = options.workspaceDir ?? process.cwd();
  let currentRole = options.role ?? "default";
  let currentModel = options.model ?? "coder";
  let currentThinking: ModelThinkingLevel = "medium";
  const cancelledSessions = new Set<string>();

  async function ensureRuntime(cwd?: string): Promise<BootedRuntime> {
    if (cwd && cwd.trim()) activeCwd = cwd;
    if (!runtime) {
      runtime = await boot({
        piHome: options.piHome,
        workspaceDir: activeCwd,
        model: options.model,
        role: options.role,
        noSandbox: options.noSandbox,
      });
      const statusWatch = runtime.hostClient.watchStatus(() => {});
      if (statusWatch.value) {
        currentRole = statusWatch.value.role;
        currentModel = statusWatch.value.model;
        if (statusWatch.value.thinkingLevel) currentThinking = statusWatch.value.thinkingLevel;
      }
      statusWatch.stop();
    }
    return runtime;
  }

  function buildConfigOptions(): readonly AcpConfigOption[] {
    return [{
      id: "thought_level",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: currentThinking,
      options: MODEL_THINKING_LEVELS.map((lvl) => ({ value: lvl, name: lvl })),
    }];
  }

  async function buildSessionState(hostClient: HarsiHostClient, sessionId: string): Promise<AcpSessionState> {
    const idx = await hostClient.getAutocompleteIndex();
    const roleNames = idx.roles.length > 0 ? idx.roles : DEFAULT_ROLES;
    const modes: AcpSessionModeState = {
      currentModeId: currentRole,
      availableModes: roleNames.map((r) => ({ id: r, name: r })),
    };
    const models: AcpSessionModelState = {
      currentModelId: currentModel,
      availableModels: [{ modelId: currentModel, name: currentModel }],
    };
    const slashCommands: AcpAvailableCommand[] = idx.commands.map((c) => ({
      name: c.replace(/^\//, ""),
      description: `HARSI command /${c.replace(/^\//, "")}`,
    }));
    const skillCommands: AcpAvailableCommand[] = idx.skills.map((s) => ({
      name: `$${s}`,
      description: `HARSI skill ${s}`,
    }));
    return {
      sessionId,
      modes,
      models,
      configOptions: buildConfigOptions(),
      availableCommands: [...slashCommands, ...skillCommands],
    };
  }

  return {
    version: options.version ?? "0.1.0",
    async getAuthMethods() {
      return [
        { id: "env", name: "Provider API keys", description: "Configure OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, or SYNTHETIC_API_KEY" },
        { id: "harsi-auth", name: "HARSI local credentials", description: "Authenticate locally and verify with `harsi auth status`" },
      ];
    },
    async createSession(cwd: string) {
      const rt = await ensureRuntime(cwd);
      const created = rt.hostClient.createNewSession
        ? await rt.hostClient.createNewSession()
        : { conversationId: rt.conversationId };
      return buildSessionState(rt.hostClient, String(created.conversationId));
    },
    async listSessions(): Promise<readonly AcpSessionSummary[]> {
      const rt = await ensureRuntime();
      const sessions = (await rt.hostClient.listSessions?.()) ?? [];
      return sessions.map((s) => ({
        sessionId: String(s.id),
        cwd: rt.workspaceDir,
        title: s.preview || `Session ${s.id}`,
        updatedAt: s.updatedAt,
      }));
    },
    async loadSession(sessionId: string, emitUpdate: (u: AcpSessionUpdate) => void) {
      const rt = await ensureRuntime();
      const convId = Number(sessionId) as ConversationId;
      if (rt.hostClient.switchSession) {
        await rt.hostClient.switchSession(convId);
      }
      const watch = rt.hostClient.watchConversation(convId, () => {});
      for (const entry of watch.value?.entries ?? []) {
        const text = extractMessageText(entry.message);
        if (!text) continue;
        const role = (entry.message as { role?: string } | undefined)?.role;
        emitUpdate({
          sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
          content: { type: "text", text },
        });
      }
      watch.stop();
      return buildSessionState(rt.hostClient, sessionId);
    },
    async setMode(_sessionId, modeId) {
      const rt = await ensureRuntime();
      await rt.hostClient.switchRole(modeId);
      currentRole = modeId;
      return (await buildSessionState(rt.hostClient, _sessionId)).modes;
    },
    async setModel(_sessionId, modelId) {
      const rt = await ensureRuntime();
      await rt.hostClient.switchModel(modelId);
      currentModel = modelId;
      return (await buildSessionState(rt.hostClient, _sessionId)).models;
    },
    async setConfigOption(_sessionId, configId, value) {
      const rt = await ensureRuntime();
      if (configId === "thought_level" && (MODEL_THINKING_LEVELS as readonly string[]).includes(value)) {
        currentThinking = value as ModelThinkingLevel;
        await rt.hostClient.setThinkingLevel?.(currentThinking);
      }
      return buildConfigOptions();
    },
    async prompt(ctx: AcpPromptContext): Promise<{ readonly stopReason: AcpStopReason }> {
      const rt = await ensureRuntime();
      const convId = (Number(ctx.sessionId) || rt.conversationId) as ConversationId;
      cancelledSessions.delete(ctx.sessionId);

      let emittedStreamLen = 0;
      let lastThinking = "";
      const seenTools = new Map<string, string>();
      const handledCheckpoints = new Set<string>();
      const baselineEntryCount = (() => {
        const w = rt.hostClient.watchConversation(convId, () => {});
        const n = w.value?.entries.length ?? 0;
        w.stop();
        return n;
      })();

      const handleConvUpdate = (update: HostConversationUpdate) => {
        if (update.thinkingSummary && update.thinkingSummary !== lastThinking) {
          lastThinking = update.thinkingSummary;
          ctx.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: update.thinkingSummary } });
        }
        for (const tool of update.nestedTools) {
          const mapped = tool.status === "running" ? "in_progress" : tool.status === "failed" ? "failed" : "completed";
          const prev = seenTools.get(tool.callId);
          if (!prev) {
            seenTools.set(tool.callId, mapped);
            ctx.emitUpdate({ sessionUpdate: "tool_call", toolCallId: tool.callId, title: tool.name, status: mapped });
          } else if (prev !== mapped) {
            seenTools.set(tool.callId, mapped);
            ctx.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: tool.callId, status: mapped });
          }
        }
        if (update.streamingText && update.streamingText.length > emittedStreamLen) {
          const delta = update.streamingText.slice(emittedStreamLen);
          emittedStreamLen = update.streamingText.length;
          ctx.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } });
        }
      };

      const handleGraph = (graph: HostTaskGraphSnapshot) => {
        for (const node of graph.nodes) {
          if (node.status !== "waiting_checkpoint" || handledCheckpoints.has(node.id)) continue;
          handledCheckpoints.add(node.id);
          const runId = String(node.metadata?.runId ?? node.parentId ?? node.id);
          const stepKey = String(node.metadata?.stepKey ?? node.id);
          void ctx.requestPermission({
            toolCall: { toolCallId: node.id, title: node.label, kind: "checkpoint", status: "pending" },
            options: [
              { optionId: "allow_once", name: "Approve", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          }).then((outcome) => {
            const approve = outcome.outcome === "selected" && outcome.optionId.startsWith("allow");
            return rt.hostClient.resolveCheckpoint(runId, stepKey, approve ? "approve" : "reject");
          });
        }
      };

      const convWatch = rt.hostClient.watchConversation(convId, handleConvUpdate);
      const graphWatch = rt.hostClient.watchTaskGraph(handleGraph);
      try {
        await rt.hostClient.submitPrompt(ctx.promptText);
        if (emittedStreamLen === 0) {
          const finalEntries = convWatch.value?.entries.slice(baselineEntryCount) ?? [];
          for (const entry of finalEntries) {
            const role = (entry.message as { role?: string } | undefined)?.role;
            if (role === "assistant") {
              const text = extractMessageText(entry.message);
              if (text) ctx.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
            }
          }
        }
        return { stopReason: cancelledSessions.has(ctx.sessionId) ? "cancelled" : "end_turn" };
      } finally {
        convWatch.stop();
        graphWatch.stop();
      }
    },
    async cancelPrompt(sessionId: string) {
      cancelledSessions.add(sessionId);
      await runtime?.hostClient.abortActiveRun?.();
    },
    async dispose() {
      await runtime?.dispose();
      runtime = undefined;
    },
  };
}
