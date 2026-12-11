import type { Readable, Writable } from "node:stream";
import {
  ACP_PROTOCOL_VERSION,
  JSON_RPC_ERROR,
  type AcpBackend,
  type AcpContentBlock,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  type JsonRpcId,
  type JsonRpcResponse,
} from "./protocol.js";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isValidRpcId = (v: unknown): v is JsonRpcId =>
  typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
const str = (p: Record<string, unknown>, key: string): string =>
  typeof p[key] === "string" ? p[key] : "";

export function extractPromptText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const item of blocks as readonly AcpContentBlock[]) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "resource" && isRecord(item.resource)) {
      const uri = str(item.resource, "uri");
      const text = str(item.resource, "text");
      parts.push(text ? `[Resource ${uri}]\n${text}` : `[Resource ${uri}]`);
    }
  }
  return parts.join("\n").trim();
}

interface PendingClientRequest {
  readonly sessionId: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Newline-delimited JSON-RPC 2.0 Agent Client Protocol (ACP) server for T3 Code
 * and any standard ACP client. Only JSON-RPC frames are written to `output`.
 */
export class AcpServer {
  private readonly backend: AcpBackend;
  private readonly input: Readable;
  private readonly output: Writable;
  private buffer = "";
  private nextClientReqId = 1;
  private readonly pendingClientRequests = new Map<JsonRpcId, PendingClientRequest>();
  private readonly activeTasks = new Set<Promise<void>>();
  private closed = false;

  constructor(options: { readonly backend: AcpBackend; readonly input: Readable; readonly output: Writable }) {
    this.backend = options.backend;
    this.input = options.input;
    this.output = options.output;
  }

  private writeFrame(frame: unknown): void {
    if (!this.closed) this.output.write(`${JSON.stringify(frame)}\n`);
  }

  private reply(id: JsonRpcId | undefined, result: unknown): void {
    if (id !== undefined) this.writeFrame({ jsonrpc: "2.0", id, result } satisfies JsonRpcResponse);
  }

  private fail(id: JsonRpcId | null | undefined, code: number, message: string): void {
    if (id !== undefined) this.writeFrame({ jsonrpc: "2.0", id, error: { code, message } } satisfies JsonRpcResponse);
  }

  private emitUpdate(sessionId: string, update: AcpSessionUpdate): void {
    this.writeFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  private requestPermission(request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    const id = `harsi-perm-${this.nextClientReqId++}`;
    return new Promise<AcpPermissionOutcome>((resolve) => {
      this.pendingClientRequests.set(id, {
        sessionId: request.sessionId,
        resolve: (result) => {
          if (isRecord(result) && isRecord(result.outcome)) {
            const inner = result.outcome;
            if (inner.outcome === "selected" && typeof inner.optionId === "string") {
              resolve({ outcome: "selected", optionId: inner.optionId });
              return;
            }
          }
          resolve({ outcome: "cancelled" });
        },
        reject: () => resolve({ outcome: "cancelled" }),
      });
      this.writeFrame({ jsonrpc: "2.0", id, method: "session/request_permission", params: request });
    });
  }

  private cancelPendingPermissions(sessionId: string): void {
    for (const [id, pending] of this.pendingClientRequests.entries()) {
      if (pending.sessionId === sessionId) {
        this.pendingClientRequests.delete(id);
        pending.resolve({ outcome: { outcome: "cancelled" } });
      }
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.fail(null, JSON_RPC_ERROR.PARSE_ERROR, "Parse error");
      return;
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0") {
      this.fail(null, JSON_RPC_ERROR.INVALID_REQUEST, "Invalid JSON-RPC 2.0 message");
      return;
    }
    if (typeof parsed.method !== "string") {
      if (isValidRpcId(parsed.id) && this.pendingClientRequests.has(parsed.id)) {
        const pending = this.pendingClientRequests.get(parsed.id)!;
        this.pendingClientRequests.delete(parsed.id);
        if (isRecord(parsed.error)) pending.reject(new Error(String(parsed.error.message ?? "Client error")));
        else pending.resolve(parsed.result);
      }
      return;
    }
    if ("id" in parsed && !isValidRpcId(parsed.id)) {
      this.fail(null, JSON_RPC_ERROR.INVALID_REQUEST, "Request id must be string or number");
      return;
    }
    const id = "id" in parsed ? (parsed.id as JsonRpcId) : undefined;
    const task = this.dispatch(parsed.method, parsed.params, id).finally(() => this.activeTasks.delete(task));
    this.activeTasks.add(task);
  }

  private async dispatch(method: string, params: unknown, id?: JsonRpcId): Promise<void> {
    const p = isRecord(params) ? params : {};
    try {
      switch (method) {
        case "initialize": {
          const authMethods = await this.backend.getAuthMethods();
          this.reply(id, {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { embeddedContext: true },
              sessionCapabilities: { list: {} },
            },
            agentInfo: { name: "harsi", title: "HARSI", version: this.backend.version },
            authMethods,
          });
          return;
        }
        case "authenticate":
          await this.backend.authenticate?.(str(p, "methodId") || "env");
          this.reply(id, {});
          return;
        case "session/new": {
          const state = await this.backend.createSession(str(p, "cwd").trim() || process.cwd());
          this.reply(id, {
            sessionId: state.sessionId,
            modes: state.modes,
            models: state.models,
            configOptions: state.configOptions,
          });
          this.emitUpdate(state.sessionId, {
            sessionUpdate: "available_commands_update",
            availableCommands: state.availableCommands,
          });
          return;
        }
        case "session/list":
          this.reply(id, { sessions: await this.backend.listSessions() });
          return;
        case "session/load":
        case "session/resume": {
          const sessionId = str(p, "sessionId").trim();
          if (!sessionId) return this.fail(id, JSON_RPC_ERROR.INVALID_PARAMS, "Missing sessionId");
          const state = await this.backend.loadSession(sessionId, (u) => this.emitUpdate(sessionId, u));
          this.reply(id, { modes: state.modes, models: state.models, configOptions: state.configOptions });
          this.emitUpdate(state.sessionId, {
            sessionUpdate: "available_commands_update",
            availableCommands: state.availableCommands,
          });
          return;
        }
        case "session/set_mode": {
          const [sessionId, modeId] = [str(p, "sessionId"), str(p, "modeId")];
          if (!sessionId || !modeId) return this.fail(id, JSON_RPC_ERROR.INVALID_PARAMS, "Missing sessionId or modeId");
          const modes = await this.backend.setMode(sessionId, modeId);
          this.reply(id, {});
          this.emitUpdate(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modes.currentModeId });
          return;
        }
        case "session/set_model": {
          const [sessionId, modelId] = [str(p, "sessionId"), str(p, "modelId")];
          if (!sessionId || !modelId) return this.fail(id, JSON_RPC_ERROR.INVALID_PARAMS, "Missing sessionId or modelId");
          await this.backend.setModel(sessionId, modelId);
          this.reply(id, {});
          return;
        }
        case "session/set_config_option": {
          const [sessionId, configId, value] = [str(p, "sessionId"), str(p, "configId"), str(p, "value")];
          if (!sessionId || !configId || !value) {
            return this.fail(id, JSON_RPC_ERROR.INVALID_PARAMS, "Missing sessionId, configId, or value");
          }
          const configOptions = await this.backend.setConfigOption(sessionId, configId, value);
          this.reply(id, { configOptions });
          this.emitUpdate(sessionId, { sessionUpdate: "config_option_update", configOptions });
          return;
        }
        case "session/prompt": {
          const sessionId = str(p, "sessionId");
          const promptText = extractPromptText(p.prompt);
          if (!sessionId || !promptText) {
            return this.fail(id, JSON_RPC_ERROR.INVALID_PARAMS, "Missing sessionId or prompt");
          }
          const result = await this.backend.prompt({
            sessionId,
            promptText,
            emitUpdate: (u) => this.emitUpdate(sessionId, u),
            requestPermission: (req) => this.requestPermission({ ...req, sessionId }),
          });
          this.reply(id, result);
          return;
        }
        case "session/cancel": {
          const sessionId = str(p, "sessionId");
          if (sessionId) {
            this.cancelPendingPermissions(sessionId);
            await this.backend.cancelPrompt(sessionId);
          }
          this.reply(id, {});
          return;
        }
        default:
          this.fail(id, JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (error) {
      this.fail(id, JSON_RPC_ERROR.INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
    }
  }

  async run(): Promise<void> {
    await new Promise<void>((resolve) => {
      const onData = (chunk: Buffer | string) => {
        this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nl = this.buffer.indexOf("\n");
        while (nl !== -1) {
          this.handleLine(this.buffer.slice(0, nl));
          this.buffer = this.buffer.slice(nl + 1);
          nl = this.buffer.indexOf("\n");
        }
      };
      const onEnd = () => {
        if (this.buffer.trim()) this.handleLine(this.buffer);
        this.buffer = "";
        this.input.off("data", onData);
        this.input.off("end", onEnd);
        this.input.off("close", onEnd);
        resolve();
      };
      this.input.on("data", onData);
      this.input.once("end", onEnd);
      this.input.once("close", onEnd);
    });
    await Promise.allSettled([...this.activeTasks]);
    for (const pending of this.pendingClientRequests.values()) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.pendingClientRequests.clear();
    this.closed = true;
    await this.backend.dispose?.();
  }
}
