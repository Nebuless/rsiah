import {
  MODEL_THINKING_LEVELS,
  type ConversationId,
  type HarsiHostClient,
  type HostStatusSnapshot,
  type ModelThinkingLevel,
} from "@harsi/core";
import { createDefaultHostStatus } from "../components/status-footer.js";
import {
  formatDoctorReport,
  runDoctor,
  type DoctorOptions,
  type DoctorReport,
} from "../doctor.js";
import type { TuiSlotRegistry } from "../slots/registry.js";
import {
  parseCommandInput,
  type ParsedInput,
  type ParsedSlashCommand,
} from "./parser.js";

export interface CommandViewOpenRequest {
  readonly view: string;
  readonly title: string;
  readonly args?: string;
  readonly rawInput: string;
  readonly data?: unknown;
}

export interface CommandViewHooks {
  readonly openOverlay?: (request: CommandViewOpenRequest) => void | Promise<void>;
  readonly openDrawer?: (request: CommandViewOpenRequest) => void | Promise<void>;
  readonly openDashboard?: (request: CommandViewOpenRequest) => void | Promise<void>;
}

export interface CommandDispatcherOptions {
  readonly hostClient?: HarsiHostClient;
  readonly slots?: TuiSlotRegistry;
  readonly piHome?: string;
  readonly getStatus?: () => HostStatusSnapshot;
  readonly getConversationId?: () => ConversationId | undefined;
  readonly isWorking?: () => boolean;
  readonly viewHooks?: CommandViewHooks;
  readonly runTranscriptCommand?: (command: "copy" | "export", args: readonly string[]) => string | Promise<string>;
  readonly runDoctorFn?: (options?: DoctorOptions) => Promise<DoctorReport>;
}

export interface CommandDispatchResult {
  readonly ok: boolean;
  readonly kind: "noop" | "prompt" | "pipeline" | "command" | "custom" | "error";
  readonly message?: string;
  readonly data?: unknown;
  readonly parsed: ParsedInput;
}

const WORKFLOW_PROMPT_COMMANDS = new Set<string>([
  "/scout",
  "/parallel-scout",
  "/oracle",
  "/council",
  "/review",
  "/parallel-review",
  "/review-loop",
  "/deep-research",
]);

const HOST_PROMPT_COMMANDS = new Set<string>([
  "/refine",
  "/memory-pin",
  "/heartbeat",
  "/autonomous",
  "/compact",
]);

function errorResult(message: string, parsed: ParsedInput): CommandDispatchResult {
  return {
    ok: false,
    kind: "error",
    message,
    parsed,
  };
}

function requireHostClient(
  hostClient: HarsiHostClient | undefined,
  commandName: string,
  parsed: ParsedInput,
): { readonly ok: true; readonly client: HarsiHostClient } | { readonly ok: false; readonly result: CommandDispatchResult } {
  if (!hostClient) {
    return {
      ok: false,
      result: errorResult(`No host client connected for ${commandName}`, parsed),
    };
  }
  return { ok: true, client: hostClient };
}

function parseOptionalJsonObject(
  rawJson: string,
): { readonly ok: true; readonly value: Readonly<Record<string, unknown>> } | { readonly ok: false; readonly error: string } {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "Payload must be a JSON object" };
    }
    return { ok: true, value: parsed as Readonly<Record<string, unknown>> };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Invalid JSON payload: ${msg}` };
  }
}

/**
 * Dispatches parsed prompts, `->` pipelines, all Section 6.3 built-in slash
 * commands, and `TuiSlotRegistry` custom commands cleanly without throwing on
 * malformed inputs.
 */
export class CommandDispatcher {
  private readonly hostClient: HarsiHostClient | undefined;
  private readonly slots: TuiSlotRegistry | undefined;
  private readonly piHome: string | undefined;
  private readonly getStatus: () => HostStatusSnapshot;
  private readonly getConversationId: () => ConversationId | undefined;
  private readonly isWorking: () => boolean;
  private readonly viewHooks: CommandViewHooks;
  private readonly runTranscriptCommand: CommandDispatcherOptions["runTranscriptCommand"];
  private readonly runDoctorFn: (options?: DoctorOptions) => Promise<DoctorReport>;

  constructor(options: CommandDispatcherOptions = {}) {
    this.hostClient = options.hostClient;
    this.slots = options.slots;
    this.piHome = options.piHome;
    this.getStatus = options.getStatus ?? createDefaultHostStatus;
    this.getConversationId = options.getConversationId ?? (() => undefined);
    this.isWorking = options.isWorking ?? (() => false);
    this.viewHooks = options.viewHooks ?? {};
    this.runTranscriptCommand = options.runTranscriptCommand;
    this.runDoctorFn = options.runDoctorFn ?? runDoctor;
  }

  async dispatch(rawInput: string): Promise<CommandDispatchResult> {
    const parsed = parseCommandInput(rawInput);

    if (parsed.kind === "empty") {
      return { ok: true, kind: "noop", parsed };
    }

    if (parsed.kind === "invalid") {
      return errorResult(parsed.error, parsed);
    }

    try {
      if (parsed.kind === "prompt") {
        const check = requireHostClient(this.hostClient, "prompt submission", parsed);
        if (!check.ok) {
          return check.result;
        }
        await check.client.submitPrompt(parsed.rawInput);
        return {
          ok: true,
          kind: "prompt",
          message: "Submitted prompt",
          parsed,
        };
      }

      if (parsed.kind === "pipeline") {
        const check = requireHostClient(this.hostClient, "pipeline", parsed);
        if (!check.ok) {
          return check.result;
        }
        await check.client.submitPrompt(parsed.rawInput);
        return {
          ok: true,
          kind: "pipeline",
          message: `Dispatched ${parsed.stages.length}-stage pipeline`,
          parsed,
        };
      }

      return await this.dispatchSlashCommand(parsed);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return errorResult(`Command failed: ${msg}`, parsed);
    }
  }

  private async dispatchSlashCommand(
    cmd: ParsedSlashCommand,
  ): Promise<CommandDispatchResult> {
    // Allow TuiSlotRegistry custom commands (or slot overrides) to execute cleanly.
    const slotCommand = this.slots?.getSlashCommand(cmd.canonicalName);
    if (slotCommand) {
      await slotCommand.execute(cmd.rawArgs, {
        commandName: cmd.canonicalName,
        args: cmd.rawArgs,
        status: this.getStatus(),
      });
      return {
        ok: true,
        kind: "custom",
        message: `Executed ${cmd.canonicalName}`,
        parsed: cmd,
      };
    }

    if (
      WORKFLOW_PROMPT_COMMANDS.has(cmd.canonicalName) ||
      HOST_PROMPT_COMMANDS.has(cmd.canonicalName) ||
      cmd.command === "skill"
    ) {
      const check = requireHostClient(this.hostClient, cmd.canonicalName, cmd);
      if (!check.ok) {
        return check.result;
      }
      await check.client.submitPrompt(cmd.rawInput);
      return {
        ok: true,
        kind: "command",
        message: `Dispatched ${cmd.canonicalName}`,
        parsed: cmd,
      };
    }

    switch (cmd.canonicalName) {
      case "/undo": {
        if (this.isWorking()) return { ok: true, kind: "command", parsed: cmd, message: "Wait for the active turn to finish (or press Esc) before running /undo." };
        const check = requireHostClient(this.hostClient, cmd.canonicalName, cmd);
        if (!check.ok) return check.result;
        if (!check.client.undoLastTurn) return errorResult("Turn rewind is unavailable", cmd);
        const result = await check.client.undoLastTurn();
        return { ok: true, kind: "command", parsed: cmd, data: result, message: result ? "Rewound last turn — prompt restored to composer." : "Nothing to undo in this session." };
      }
      case "/editor":
        return errorResult("External editor is only available in the TUI", cmd);
      case "/copy":
      case "/export": {
        if (!this.runTranscriptCommand) return errorResult("Transcript commands are unavailable", cmd);
        const message = await this.runTranscriptCommand(cmd.canonicalName === "/copy" ? "copy" : "export", cmd.args);
        return { ok: true, kind: "command", message, parsed: cmd };

      }
      case "/new":
      case "/clear": {
        const check = requireHostClient(this.hostClient, cmd.canonicalName, cmd);
        if (!check.ok) return check.result;
        if (!check.client.createNewSession) return errorResult("Session creation is unavailable", cmd);
        const result = await check.client.createNewSession();
        await this.viewHooks.openOverlay?.({ view: "session-changed", title: "New session", rawInput: cmd.rawInput, data: result.conversationId });
        return { ok: true, kind: "command", parsed: cmd };
      }
      case "/sessions": {
        await this.viewHooks.openOverlay?.({ view: "sessions", title: "Sessions", rawInput: cmd.rawInput });
        return { ok: true, kind: "command", parsed: cmd };
      }
      case "/workflow":
      case "/workflows":
      case "/wf": {
        await this.viewHooks.openDashboard?.({
          view: "workflow",
          title: "Workflow Inspector",
          args: cmd.rawArgs,
          rawInput: cmd.rawInput,
        });
        return {
          ok: true,
          kind: "command",
          message: "Opened workflow inspector",
          parsed: cmd,
        };
      }

      case "/steer": {
        const check = requireHostClient(this.hostClient, "/steer", cmd);
        if (!check.ok) return check.result;
        const message = cmd.rawArgs.trim();
        if (!message) {
          return errorResult("Usage: /steer <message>", cmd);
        }
        if (check.client.steerActiveRun) {
          await check.client.steerActiveRun(message);
        } else {
          await check.client.submitPrompt(message, { mode: "steer" });
        }
        return {
          ok: true,
          kind: "command",
          message: `Steered active run: ${message.slice(0, 80)}${message.length > 80 ? "…" : ""}`,
          parsed: cmd,
        };
      }

      case "/queue": {
        const check = requireHostClient(this.hostClient, "/queue", cmd);
        if (!check.ok) return check.result;
        const raw = cmd.rawArgs.trim();
        if (!raw || raw === "list") {
          const items = check.client.listQueuedPrompts?.() ?? [];
          if (items.length === 0) {
            return {
              ok: true,
              kind: "command",
              message: "Queue is empty. Use /queue <message> or type while the agent is running.",
              parsed: cmd,
            };
          }
          const summary = items
            .map((item, idx) => `${idx + 1}. ${item.text.slice(0, 72)}${item.text.length > 72 ? "…" : ""}`)
            .join("\n");
          return {
            ok: true,
            kind: "command",
            message: `Queued prompts (${items.length}):\n${summary}`,
            data: items,
            parsed: cmd,
          };
        }
        if (raw === "clear") {
          const cleared = check.client.clearQueuedPrompts
            ? await check.client.clearQueuedPrompts()
            : 0;
          return {
            ok: true,
            kind: "command",
            message: cleared > 0 ? `Cleared ${cleared} queued prompt${cleared === 1 ? "" : "s"}.` : "Queue was already empty.",
            parsed: cmd,
          };
        }
        if (check.client.queuePrompt) {
          const queued = await check.client.queuePrompt(raw);
          return {
            ok: true,
            kind: "command",
            message: `Queued (#${queued.position}): ${raw.slice(0, 80)}${raw.length > 80 ? "…" : ""}`,
            data: queued,
            parsed: cmd,
          };
        }
        await check.client.submitPrompt(raw, { mode: "queue" });
        return {
          ok: true,
          kind: "command",
          message: `Queued: ${raw.slice(0, 80)}${raw.length > 80 ? "…" : ""}`,
          parsed: cmd,
        };
      }

      case "/agents": {
        await this.viewHooks.openDashboard?.({
          view: "agents",
          title: "Agents Inspector",
          args: cmd.rawArgs,
          rawInput: cmd.rawInput,
        });
        return {
          ok: true,
          kind: "command",
          message: "Opened agents inspector",
          parsed: cmd,
        };
      }

      case "/subagents":
        return await this.handleSubagents(cmd);

      case "/themes":
      case "/theme":
      case "/help": {
        if (cmd.args.length > (cmd.canonicalName === "/theme" ? 1 : 0)) return errorResult(`Usage: ${cmd.command}${cmd.canonicalName === "/theme" ? " [name]" : ""}`, cmd);
        await this.viewHooks.openOverlay?.({ view: cmd.canonicalName === "/help" ? "help" : "theme-picker", title: cmd.canonicalName === "/help" ? "Help" : "Themes", rawInput: cmd.rawInput, ...(cmd.args[0] ? { args: cmd.args[0] } : {}) });
        return { ok: true, kind: "command", parsed: cmd };
      }

      case "/role": {
        const roleName = cmd.args[0];
        if (!roleName) {
          await this.viewHooks.openOverlay?.({
            view: "role-picker",
            title: "Select Role",
            rawInput: cmd.rawInput,
          });
          return {
            ok: true,
            kind: "command",
            message: "Opened role picker",
            parsed: cmd,
          };
        }
        const check = requireHostClient(this.hostClient, "/role", cmd);
        if (!check.ok) {
          return check.result;
        }
        await check.client.switchRole(roleName);
        return {
          ok: true,
          kind: "command",
          message: `Switched role to ${roleName}`,
          parsed: cmd,
        };
      }

      case "/model": {
        const modelId = cmd.args[0];
        if (!modelId) {
          await this.viewHooks.openOverlay?.({
            view: "model-picker",
            title: "Select Model",
            rawInput: cmd.rawInput,
          });
          return {
            ok: true,
            kind: "command",
            message: "Opened model picker",
            parsed: cmd,
          };
        }
        if (cmd.args.length > 1) {
          return errorResult("Usage: /model [model-id]", cmd);
        }
        const check = requireHostClient(this.hostClient, "/model", cmd);
        if (!check.ok) {
          return check.result;
        }
        await check.client.switchModel(modelId);
        return {
          ok: true,
          kind: "command",
          message: `Switched model to ${modelId}`,
          parsed: cmd,
        };
      }

      case "/reasoning": {
        const rawLevel = cmd.args[0]?.trim().toLowerCase();
        if (!rawLevel) {
          const current = this.getStatus?.().thinkingLevel ?? "off";
          return {
            ok: true,
            kind: "command",
            message: `Reasoning effort: ${current} (usage: /reasoning <${MODEL_THINKING_LEVELS.join("|")}>)`,
            parsed: cmd,
          };
        }
        if (cmd.args.length > 1) {
          return errorResult(
            `Usage: /reasoning <${MODEL_THINKING_LEVELS.join("|")}>`,
            cmd,
          );
        }
        const normalized = rawLevel === "none" ? "off" : rawLevel;
        if (!(MODEL_THINKING_LEVELS as readonly string[]).includes(normalized)) {
          return errorResult(
            `Invalid reasoning level '${rawLevel}'. Allowed: ${MODEL_THINKING_LEVELS.join(", ")}`,
            cmd,
          );
        }
        const check = requireHostClient(this.hostClient, "/reasoning", cmd);
        if (!check.ok) {
          return check.result;
        }
        if (!check.client.setThinkingLevel) {
          return errorResult(
            "/reasoning requires a host client that supports setThinkingLevel()",
            cmd,
          );
        }
        await check.client.setThinkingLevel(normalized as ModelThinkingLevel);
        return {
          ok: true,
          kind: "command",
          message: `Reasoning effort set to ${normalized}`,
          parsed: cmd,
        };
      }

      case "/custom-provider":
        return await this.handleCustomProvider(cmd);

      case "/login": {
        const providerId = cmd.args[0];
        if (!providerId) {
          await this.viewHooks.openOverlay?.({
            view: "oauth-login",
            title: "OAuth Login",
            rawInput: cmd.rawInput,
          });
          return {
            ok: true,
            kind: "command",
            message: "Opened OAuth login",
            parsed: cmd,
          };
        }
        if (cmd.args.length > 1) {
          return errorResult("Usage: /login [provider-id]", cmd);
        }
        const check = requireHostClient(this.hostClient, "/login", cmd);
        if (!check.ok) {
          return check.result;
        }
        await check.client.runOAuthLogin(providerId);
        return {
          ok: true,
          kind: "command",
          message: `Logged in to ${providerId}`,
          parsed: cmd,
        };
      }

      case "/logout": {
        await this.viewHooks.openOverlay?.({
          view: "oauth-logout",
          title: "OAuth Logout",
          args: cmd.rawArgs,
          rawInput: cmd.rawInput,
        });
        return {
          ok: true,
          kind: "command",
          message: cmd.args[0]
            ? `Requested logout for ${cmd.args[0]}`
            : "Opened OAuth logout",
          parsed: cmd,
        };
      }

      case "/skills":
        return await this.handleSkills(cmd);

      case "/harness diff": {
        if (cmd.args.length > 0) {
          return errorResult("Usage: /harness diff", cmd);
        }
        const check = requireHostClient(this.hostClient, "/harness diff", cmd);
        if (!check.ok) {
          return check.result;
        }
        const diff = await check.client.getHarnessDiff();
        await this.viewHooks.openOverlay?.({
          view: "harness-diff",
          title: "Harness Diff",
          data: diff,
          rawInput: cmd.rawInput,
        });
        return {
          ok: true,
          kind: "command",
          message: diff.length > 0 ? diff : "No harness diff.",
          data: diff,
          parsed: cmd,
        };
      }

      case "/harness undo":
        return await this.handleHarnessUndo(cmd);

      case "/sim":
        return await this.handleSim(cmd);

      case "/pause-rsi": {
        if (cmd.args.length > 0) {
          return errorResult("Usage: /pause-rsi", cmd);
        }
        const check = requireHostClient(this.hostClient, "/pause-rsi", cmd);
        if (!check.ok) {
          return check.result;
        }
        await check.client.setRsiPaused(true);
        return {
          ok: true,
          kind: "command",
          message: "Paused RSI",
          parsed: cmd,
        };
      }

      case "/resume-rsi": {
        if (cmd.args.length > 0) {
          return errorResult("Usage: /resume-rsi", cmd);
        }
        const check = requireHostClient(this.hostClient, "/resume-rsi", cmd);
        if (!check.ok) {
          return check.result;
        }
        await check.client.setRsiPaused(false);
        return {
          ok: true,
          kind: "command",
          message: "Resumed RSI",
          parsed: cmd,
        };
      }

      case "/preview-context": {
        if (cmd.args.length > 0) {
          return errorResult("Usage: /preview-context", cmd);
        }
        const check = requireHostClient(this.hostClient, "/preview-context", cmd);
        if (!check.ok) {
          return check.result;
        }
        const convId = this.getConversationId();
        if (!convId) {
          return errorResult("No active conversation for /preview-context", cmd);
        }
        const preview = await check.client.previewContext(convId);
        await this.viewHooks.openDashboard?.({
          view: "preview-context",
          title: "Context Preview",
          data: preview,
          rawInput: cmd.rawInput,
        });
        return {
          ok: true,
          kind: "command",
          message: `Context: ${preview.totalTokens} tokens (${preview.sections.length} sections)`,
          data: preview,
          parsed: cmd,
        };
      }

      case "/goal": {
        if (cmd.args.length === 0 && this.viewHooks.openOverlay) {
          await this.viewHooks.openOverlay({
            view: "goal",
            title: "Goal",
            rawInput: cmd.rawInput,
          });
          return {
            ok: true,
            kind: "command",
            message: "Opened goal view",
            parsed: cmd,
          };
        }
        const check = requireHostClient(this.hostClient, "/goal", cmd);
        if (!check.ok) {
          return check.result;
        }
        await check.client.submitPrompt(cmd.rawInput);
        return {
          ok: true,
          kind: "command",
          message: "Submitted /goal",
          parsed: cmd,
        };
      }

      case "/doctor": {
        for (const arg of cmd.args) {
          if (arg !== "--fix") {
            return errorResult(`Unknown flag for /doctor: ${arg}`, cmd);
          }
        }
        const report = await this.runDoctorFn({
          ...(this.piHome ? { piHome: this.piHome } : {}),
          fix: Boolean(cmd.flags.fix),
        });
        await this.viewHooks.openOverlay?.({
          view: "doctor",
          title: "Harsi Doctor",
          data: report,
          rawInput: cmd.rawInput,
        });
        return {
          ok: report.exitCode === 0,
          kind: "command",
          message: formatDoctorReport(report),
          data: report,
          parsed: cmd,
        };
      }

      default:
        return errorResult(`Unknown slash command: ${cmd.canonicalName}`, cmd);
    }
  }

  private async handleSubagents(
    cmd: ParsedSlashCommand,
  ): Promise<CommandDispatchResult> {
    if (cmd.args.length === 0) {
      await this.viewHooks.openDashboard?.({
        view: "subagents",
        title: "Subagents Inspector",
        rawInput: cmd.rawInput,
      });
      return {
        ok: true,
        kind: "command",
        message: "Opened subagents inspector",
        parsed: cmd,
      };
    }

    const action = cmd.args[0];
    const targetId = cmd.args[1];
    if (!targetId) {
      return errorResult(
        "Usage: /subagents [steer <id> <msg> | stop <id> | retry <id>]",
        cmd,
      );
    }

    const check = requireHostClient(this.hostClient, "/subagents", cmd);
    if (!check.ok) {
      return check.result;
    }

    if (action === "steer") {
      const msg = cmd.args.slice(2).join(" ").trim();
      if (msg.length === 0) {
        return errorResult("Usage: /subagents steer <id> <message>", cmd);
      }
      await check.client.steerSubagent(targetId, msg);
      return {
        ok: true,
        kind: "command",
        message: `Steered subagent ${targetId}`,
        parsed: cmd,
      };
    }

    if (action === "stop" && cmd.args.length === 2) {
      await check.client.stopSubagent(targetId);
      return {
        ok: true,
        kind: "command",
        message: `Stopped subagent ${targetId}`,
        parsed: cmd,
      };
    }

    if (action === "retry" && cmd.args.length === 2) {
      await check.client.retrySubagent(targetId);
      return {
        ok: true,
        kind: "command",
        message: `Retried subagent ${targetId}`,
        parsed: cmd,
      };
    }

    return errorResult(
      "Usage: /subagents [steer <id> <msg> | stop <id> | retry <id>]",
      cmd,
    );
  }

  private async handleCustomProvider(
    cmd: ParsedSlashCommand,
  ): Promise<CommandDispatchResult> {
    const check = requireHostClient(this.hostClient, "/custom-provider", cmd);
    if (!check.ok) {
      return check.result;
    }

    if (cmd.args.length === 0) {
      const data = await check.client.manageCustomProviders({ action: "list" });
      await this.viewHooks.openDrawer?.({
        view: "custom-provider",
        title: "Custom Providers",
        data,
        rawInput: cmd.rawInput,
      });
      return {
        ok: true,
        kind: "command",
        message: "Opened custom providers drawer",
        data,
        parsed: cmd,
      };
    }

    const action = cmd.args[0];
    if (action === "list" || action === "sync") {
      if (cmd.args.length > 1) {
        return errorResult(`Usage: /custom-provider ${action}`, cmd);
      }
      const data = await check.client.manageCustomProviders({ action });
      return {
        ok: true,
        kind: "command",
        message: `Executed /custom-provider ${action}`,
        data,
        parsed: cmd,
      };
    }

    if (action === "remove" || action === "discover" || action === "test") {
      const slug = cmd.args[1];
      if (!slug || cmd.args.length > 2) {
        return errorResult(`Usage: /custom-provider ${action} <slug>`, cmd);
      }
      const data = await check.client.manageCustomProviders({
        action,
        slug,
      });
      return {
        ok: true,
        kind: "command",
        message:
          action === "remove"
            ? `Removed custom provider ${slug}`
            : action === "discover"
              ? `Discovered models for ${slug}`
              : `Tested custom provider ${slug}`,
        data,
        parsed: cmd,
      };
    }

    if (action === "upsert") {
      const slug = cmd.args[1];
      if (!slug) {
        return errorResult("Usage: /custom-provider upsert <slug> [json]", cmd);
      }
      let payload: Readonly<Record<string, unknown>> | undefined;
      if (cmd.args.length > 2) {
        const jsonText = cmd.args.slice(2).join(" ");
        const parsedJson = parseOptionalJsonObject(jsonText);
        if (!parsedJson.ok) {
          return errorResult(parsedJson.error, cmd);
        }
        payload = parsedJson.value;
      }
      const data = await check.client.manageCustomProviders({
        action: "upsert",
        slug,
        ...(payload ? { payload } : {}),
      });
      return {
        ok: true,
        kind: "command",
        message: `Upserted custom provider ${slug}`,
        data,
        parsed: cmd,
      };
    }

    return errorResult(
      "Usage: /custom-provider [list | sync | upsert <slug> [json] | remove <slug>]",
      cmd,
    );
  }

  private async handleSkills(
    cmd: ParsedSlashCommand,
  ): Promise<CommandDispatchResult> {
    const check = requireHostClient(this.hostClient, "/skills", cmd);
    if (!check.ok) {
      return check.result;
    }

    if (cmd.args.length === 0) {
      const data = await check.client.manageSkills({ action: "list" });
      await this.viewHooks.openDrawer?.({
        view: "skills",
        title: "Skills Manager",
        data,
        rawInput: cmd.rawInput,
      });
      return {
        ok: true,
        kind: "command",
        message: "Opened skills manager",
        data,
        parsed: cmd,
      };
    }

    const action = cmd.args[0];
    if (action === "list") {
      if (cmd.args.length > 1) {
        return errorResult("Usage: /skills list", cmd);
      }
      const data = await check.client.manageSkills({ action: "list" });
      return {
        ok: true,
        kind: "command",
        message: "Listed skills",
        data,
        parsed: cmd,
      };
    }

    if (action === "install") {
      const first = cmd.args[1];
      if (!first) {
        return errorResult("Usage: /skills install <slug|source> [source]", cmd);
      }
      const source = cmd.args[2] ?? first;
      const slug = cmd.args[2] ? first : undefined;
      const data = await check.client.manageSkills({
        action: "install",
        ...(slug ? { slug } : {}),
        source,
      });
      return {
        ok: true,
        kind: "command",
        message: `Installed skill from ${source}`,
        data,
        parsed: cmd,
      };
    }

    if (
      action === "remove" ||
      action === "inspect" ||
      action === "preview" ||
      action === "toggle"
    ) {
      const slug = cmd.args[1];
      if (!slug || cmd.args.length > 2) {
        return errorResult(`Usage: /skills ${action} <slug>`, cmd);
      }
      const data = await check.client.manageSkills({ action, slug });
      return {
        ok: true,
        kind: "command",
        message:
          action === "remove"
            ? `Removed skill ${slug}`
            : action === "toggle"
              ? `Toggled skill ${slug}`
              : `Inspected skill ${slug}`,
        data,
        parsed: cmd,
      };
    }

    return errorResult(
      "Usage: /skills [list | install <slug|source> [source] | remove <slug> | inspect <slug> | preview <slug> | toggle <slug>]",
      cmd,
    );
  }

  private async handleHarnessUndo(
    cmd: ParsedSlashCommand,
  ): Promise<CommandDispatchResult> {
    let logToSim = true;
    let dryRun = false;

    for (const arg of cmd.args) {
      if (arg === "--log-to-sim") {
        logToSim = true;
      } else if (arg === "--no-log-to-sim") {
        logToSim = false;
      } else if (arg === "--dry-run") {
        dryRun = true;
      } else {
        return errorResult(
          `Unknown option for /harness undo: ${arg}`,
          cmd,
        );
      }
    }

    if (dryRun) {
      return {
        ok: true,
        kind: "command",
        message: `Dry-run: would undo last harness edit (logToSim=${String(logToSim)})`,
        parsed: cmd,
      };
    }

    const check = requireHostClient(this.hostClient, "/harness undo", cmd);
    if (!check.ok) {
      return check.result;
    }

    await check.client.undoLastHarnessEdit(logToSim);
    return {
      ok: true,
      kind: "command",
      message: `Reverted last harness edit (logToSim=${String(logToSim)})`,
      parsed: cmd,
    };
  }

  private async handleSim(cmd: ParsedSlashCommand): Promise<CommandDispatchResult> {
    let rootCauseId: string | undefined;

    for (let i = 0; i < cmd.args.length; i += 1) {
      const arg = cmd.args[i] ?? "";
      if (arg === "--root-cause") {
        const val = cmd.args[i + 1];
        if (!val || val.startsWith("--")) {
          return errorResult("Missing value for --root-cause", cmd);
        }
        rootCauseId = val;
        i += 1;
      } else if (arg.startsWith("--root-cause=")) {
        const val = arg.slice("--root-cause=".length);
        if (val.length === 0) {
          return errorResult("Missing value for --root-cause=", cmd);
        }
        rootCauseId = val;
      } else if (arg.startsWith("-")) {
        return errorResult(`Unknown option for /sim: ${arg}`, cmd);
      } else if (rootCauseId === undefined) {
        rootCauseId = arg;
      } else {
        return errorResult("Usage: /sim [--root-cause <id> | <id>]", cmd);
      }
    }

    const check = requireHostClient(this.hostClient, "/sim", cmd);
    if (!check.ok) {
      return check.result;
    }

    const records = await check.client.listSimRecords(rootCauseId);
    await this.viewHooks.openDashboard?.({
      view: "sim",
      title: "SIM Explorer",
      ...(rootCauseId !== undefined ? { args: rootCauseId } : {}),
      data: records,
      rawInput: cmd.rawInput,
    });
    return {
      ok: true,
      kind: "command",
      message: `Loaded ${records.length} SIM record(s)`,
      data: records,
      parsed: cmd,
    };
  }
}
