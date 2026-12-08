import type {
  ConversationId,
  EntryId,
  Message,
  ModelThinkingLevel,
  WatchHandle,
} from "./adapters/index.js";
import type { ModelProfileTier } from "./manifest.js";

export interface HostModifiedFile {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly untracked?: boolean;
}

export interface HostStatusSnapshot {
  readonly role: string;
  readonly model: string;
  readonly modelProfile: ModelProfileTier;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly harnessSha: string;
  readonly sessionOverlayCount: number;
  readonly sandboxMode: "enforced" | "disabled";
  readonly rsiPaused: boolean;
  readonly usageUsd: number;
  readonly contextTokens: number;
  readonly diagnostics: readonly string[];
  readonly modifiedFiles?: readonly HostModifiedFile[];
  readonly queuedPromptCount?: number;
}

export interface HostTaskGraphNode {
  readonly id: string;
  readonly kind: "workflow" | "subagent" | "checkpoint";
  readonly label: string;
  readonly status: "pending" | "running" | "waiting_checkpoint" | "completed" | "failed" | "stopped";
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly parentId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface HostTaskGraphSnapshot {
  readonly nodes: readonly HostTaskGraphNode[];
}

export interface HostConversationUpdate {
  readonly conversationId: ConversationId;
  readonly entries: readonly {
    readonly id: EntryId;
    readonly message?: Message;
  }[];
  readonly streamingText?: string;
  readonly thinkingSummary?: string;
  readonly turnError?: string;
  readonly isWorking?: boolean;
  readonly nestedTools: readonly {
    readonly callId: string;
    readonly name: string;
    readonly status: string;
  }[];
}

export interface ContextPreviewSection {
  readonly name: string;
  readonly tokens: number;
  readonly cacheable: boolean;
}

export interface ContextPreviewResult {
  readonly conversationId: ConversationId;
  readonly sections: readonly ContextPreviewSection[];
  readonly cacheBoundarySectionIndex: number;
  readonly totalTokens: number;
}

export interface AutocompleteIndex {
  readonly commands: readonly string[];
  readonly workflows: readonly string[];
  readonly skills: readonly string[];
  readonly roles: readonly string[];
  readonly workspaceFiles: readonly string[];
  readonly engramTopics: readonly string[];
}

export interface SimRecordSummary {
  readonly id: string;
  readonly rootCauseId: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly outcome?: "promoted" | "rejected" | "reverted" | "canary_warning";
  readonly revertedCommitSha?: string;
}

export interface CustomProviderCommand {
  readonly action: "list" | "upsert" | "remove" | "sync" | "discover" | "test";
  readonly slug?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface SkillManagementCommand {
  readonly action:
    | "list"
    | "install"
    | "remove"
    | "inspect"
    | "preview"
    | "toggle"
    | "create";
  readonly slug?: string;
  readonly source?: string;
  readonly enabled?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/**
 * Typed boundary contract between the Harsi agent backend and `packages/cli` TUI.
 * Matches `harsi-agent-SPEC.md` Section 10.
 */
export interface ShellEscapeResult {
  readonly command: string;
  readonly output: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly truncated?: boolean;
  readonly blockedReason?: string;
}

export interface HostSessionSummary {
  readonly id: ConversationId;
  readonly active: boolean;
  readonly messageCount: number;
  readonly preview: string;
  readonly updatedAt?: string;
}

export interface UndoTurnResult {
  conversationId: string;
  restoredPrompt: string;
  forkedFromEntryId?: number;
}

export interface SubmitPromptOptions {
  /**
   * Delivery mode when the active conversation is busy:
   * - `"auto"` (default): deliver immediately when idle, queue as follow-up when busy
   * - `"steer"`: inject mid-run steer via Pi Durable `whenBusy: "steer"`
   * - `"queue"`: enqueue as follow-up via Pi Durable `whenBusy: "followUp"`
   */
  readonly mode?: "auto" | "steer" | "queue";
}

export interface QueuedPromptSummary {
  readonly id: string;
  readonly text: string;
  readonly queuedAt: number;
}

export interface HarsiHostClient {
  undoLastTurn?(): Promise<UndoTurnResult | null>;
  listSessions?(): Promise<readonly HostSessionSummary[]>;
  createNewSession?(): Promise<{ readonly conversationId: ConversationId }>;
  switchSession?(conversationId: ConversationId): Promise<{ readonly conversationId: ConversationId }>;
  watchConversation(
    convId: ConversationId,
    onUpdate: (update: HostConversationUpdate) => void,
  ): WatchHandle<HostConversationUpdate>;
  watchTaskGraph(
    onUpdate: (graph: HostTaskGraphSnapshot) => void,
  ): WatchHandle<HostTaskGraphSnapshot>;
  watchStatus(
    onUpdate: (status: HostStatusSnapshot) => void,
  ): WatchHandle<HostStatusSnapshot>;

  submitPrompt(rawInput: string, options?: SubmitPromptOptions): Promise<void>;
  steerActiveRun?(message: string): Promise<void>;
  queuePrompt?(message: string): Promise<{ readonly id: string; readonly position: number }>;
  listQueuedPrompts?(): readonly QueuedPromptSummary[];
  clearQueuedPrompts?(): Promise<number>;
  runShellEscape?(command: string): Promise<ShellEscapeResult>;
  abortActiveRun?(): Promise<void>;
  switchModel(id: string): Promise<void>;
  switchRole(name: string): Promise<void>;
  setThinkingLevel?(level: ModelThinkingLevel): Promise<void>;
  resolveCheckpoint(
    runId: string,
    stepKey: string,
    decision: "approve" | "reject" | "edit",
    options?: {
      readonly editedPayload?: unknown;
      readonly reason?: string;
    },
  ): Promise<void>;
  steerSubagent(id: string, msg: string): Promise<void>;
  stopSubagent(id: string): Promise<void>;
  retrySubagent(id: string): Promise<void>;
  getHarnessDiff(): Promise<string>;
  undoLastHarnessEdit(logToSim: boolean): Promise<void>;
  setRsiPaused(paused: boolean): Promise<void>;
  previewContext(convId: ConversationId): Promise<ContextPreviewResult>;
  listSimRecords(rootCauseId?: string): Promise<readonly SimRecordSummary[]>;
  getAutocompleteIndex(): Promise<AutocompleteIndex>;
  manageCustomProviders(
    command: CustomProviderCommand,
  ): Promise<Readonly<Record<string, unknown>>>;
  manageSkills(
    command: SkillManagementCommand,
  ): Promise<Readonly<Record<string, unknown>>>;
  runOAuthLogin(providerId: string): Promise<void>;
}
