export const ACP_PROTOCOL_VERSION = 1 as const;

export const JSON_RPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export type AcpStopReason = "end_turn" | "cancelled" | "max_tokens" | "refusal";

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "resource";
      readonly resource: { readonly uri: string; readonly text?: string; readonly mimeType?: string };
    };

export interface AcpAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionMode {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionModeState {
  readonly currentModeId: string;
  readonly availableModes: readonly AcpSessionMode[];
}

export interface AcpModelInfo {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionModelState {
  readonly currentModelId: string;
  readonly availableModels: readonly AcpModelInfo[];
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: "model" | "mode" | "thought_level" | string;
  readonly type: "select";
  readonly currentValue: string;
  readonly options: readonly { readonly value: string; readonly name: string; readonly description?: string }[];
}

export interface AcpAvailableCommand {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint: string };
}

export interface AcpSessionSummary {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title?: string;
  readonly updatedAt?: string;
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

export interface AcpPermissionRequest {
  readonly sessionId: string;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title: string;
    readonly kind?: string;
    readonly status?: "pending" | "in_progress" | "completed" | "failed";
    readonly rawInput?: unknown;
  };
  readonly options: readonly AcpPermissionOption[];
}

export type AcpSessionUpdate =
  | { readonly sessionUpdate: "user_message_chunk"; readonly content: { readonly type: "text"; readonly text: string } }
  | { readonly sessionUpdate: "agent_message_chunk"; readonly content: { readonly type: "text"; readonly text: string } }
  | { readonly sessionUpdate: "agent_thought_chunk"; readonly content: { readonly type: "text"; readonly text: string } }
  | {
      readonly sessionUpdate: "tool_call";
      readonly toolCallId: string;
      readonly title: string;
      readonly kind?: string;
      readonly status: "pending" | "in_progress" | "completed" | "failed";
    }
  | {
      readonly sessionUpdate: "tool_call_update";
      readonly toolCallId: string;
      readonly status?: "pending" | "in_progress" | "completed" | "failed";
      readonly title?: string;
    }
  | { readonly sessionUpdate: "available_commands_update"; readonly availableCommands: readonly AcpAvailableCommand[] }
  | { readonly sessionUpdate: "current_mode_update"; readonly currentModeId: string }
  | { readonly sessionUpdate: "config_option_update"; readonly configOptions: readonly AcpConfigOption[] }
  | {
      readonly sessionUpdate: "usage_update";
      readonly size: number;
      readonly used: number;
      readonly cost?: { readonly amount: number; readonly currency: string };
    };

export interface AcpSessionState {
  readonly sessionId: string;
  readonly modes: AcpSessionModeState;
  readonly models: AcpSessionModelState;
  readonly configOptions: readonly AcpConfigOption[];
  readonly availableCommands: readonly AcpAvailableCommand[];
}

export interface AcpPromptContext {
  readonly sessionId: string;
  readonly promptText: string;
  readonly emitUpdate: (update: AcpSessionUpdate) => void;
  readonly requestPermission: (
    request: Omit<AcpPermissionRequest, "sessionId">,
  ) => Promise<AcpPermissionOutcome>;
}

export interface AcpBackend {
  readonly version: string;
  getAuthMethods(): Promise<readonly AcpAuthMethod[]>;
  authenticate?(methodId: string): Promise<void>;
  createSession(cwd: string): Promise<AcpSessionState>;
  listSessions(): Promise<readonly AcpSessionSummary[]>;
  loadSession(sessionId: string, emitUpdate: (update: AcpSessionUpdate) => void): Promise<AcpSessionState>;
  setMode(sessionId: string, modeId: string): Promise<AcpSessionModeState>;
  setModel(sessionId: string, modelId: string): Promise<AcpSessionModelState>;
  setConfigOption(sessionId: string, configId: string, value: string): Promise<readonly AcpConfigOption[]>;
  prompt(ctx: AcpPromptContext): Promise<{ readonly stopReason: AcpStopReason }>;
  cancelPrompt(sessionId: string): Promise<void>;
  dispose?(): Promise<void>;
}
