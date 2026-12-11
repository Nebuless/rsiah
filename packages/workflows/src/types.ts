import type {
  ConversationId,
  ExecutionEnv,
  JsonValue,
  Schema,
  TaskId,
} from "@harsi/core";
import type { RoleParentCeiling } from "@harsi/roles";

export type WorkflowRunStatus =
  | "running"
  | "parked"
  | "waiting_checkpoint"
  | "completed"
  | "failed"
  | "aborted";

export type WorkflowStepStatus =
  | "running"
  | "parked"
  | "waiting_checkpoint"
  | "completed"
  | "failed";

export class DivergentWorkflowReplayError extends Error {
  readonly runId: string;
  readonly stepKey: string;
  readonly expectedDigest: string;
  readonly actualDigest: string;

  constructor(
    runId: string,
    stepKey: string,
    expectedDigest: string,
    actualDigest: string,
  ) {
    super(
      `Divergent workflow replay at run '${runId}', step '${stepKey}': expected digest ${expectedDigest}, got ${actualDigest}`,
    );
    this.name = "DivergentWorkflowReplayError";
    this.runId = runId;
    this.stepKey = stepKey;
    this.expectedDigest = expectedDigest;
    this.actualDigest = actualDigest;
  }
}

export class WorkflowBudgetExceededError extends Error {
  readonly runId: string;
  readonly kind: "cost_usd" | "tokens";
  readonly limit: number;
  readonly actual: number;

  constructor(
    runId: string,
    kind: "cost_usd" | "tokens",
    limit: number,
    actual: number,
  ) {
    super(
      `Workflow '${runId}' exceeded hard ${kind} budget (${actual} > ${limit})`,
    );
    this.name = "WorkflowBudgetExceededError";
    this.runId = runId;
    this.kind = kind;
    this.limit = limit;
    this.actual = actual;
  }
}

export class WorkflowResultValidationError extends Error {
  readonly convId: string;
  readonly errors: readonly string[];

  constructor(convId: string, message: string, errors: readonly string[]) {
    super(message);
    this.name = "WorkflowResultValidationError";
    this.convId = convId;
    this.errors = errors;
  }
}

export class WorkflowCheckpointRejectedError extends Error {
  readonly runId: string;
  readonly checkpointName: string;
  readonly reason?: string;

  constructor(runId: string, checkpointName: string, reason?: string) {
    super(
      `Workflow '${runId}' checkpoint '${checkpointName}' was rejected${reason ? `: ${reason}` : ""}`,
    );
    this.name = "WorkflowCheckpointRejectedError";
    this.runId = runId;
    this.checkpointName = checkpointName;
    if (reason !== undefined) {
      this.reason = reason;
    }
  }
}

export interface WorkflowBudgetConfig {
  readonly softUsd?: number;
  readonly hardUsd?: number;
  readonly softTokens?: number;
  readonly hardTokens?: number;
}

export interface WorkflowBudgetWarning {
  readonly runId: string;
  readonly kind: "cost_usd" | "tokens";
  readonly limit: number;
  readonly actual: number;
  readonly stepKey: string;
}

export interface WorkflowUsageTotals {
  readonly costUsd: number;
  readonly tokensUsed: number;
}

export interface WorkflowHandle {
  readonly run_id: string;
  readonly name: string;
  readonly status: WorkflowRunStatus;
  readonly taskId?: TaskId | string;
  readonly result?: unknown;
  readonly error?: string;
}

export interface CheckpointDecision {
  readonly decision: "approve" | "reject" | "edit";
  readonly editedPayload?: unknown;
  readonly reason?: string;
}

export interface WorkflowRunRecord {
  readonly runId: string;
  readonly workflowName: string;
  readonly parentConvId: string | null;
  readonly status: WorkflowRunStatus;
  readonly inputJson: string | null;
  readonly resultJson: string | null;
  readonly errorJson: string | null;
  readonly costUsd: number;
  readonly tokensUsed: number;
  readonly taskId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkflowStepRecord {
  readonly runId: string;
  readonly stepKey: string;
  readonly kind: string;
  readonly status: WorkflowStepStatus;
  readonly inputDigest: string;
  readonly outputJson: string | null;
  readonly childConvId: string | null;
  readonly costUsd: number;
  readonly tokensUsed: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type AgentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface WorkflowAgentOptions {
  readonly stepKey?: string;
  readonly role?: string;
  readonly schema?: Schema;
  readonly model?: string;
  readonly thinkingLevel?: AgentThinkingLevel;
  readonly cwd?: string;
  readonly maxTurns?: number;
  readonly maxCostUsd?: number;
  readonly timeoutMs?: number;
  readonly maxRepairTurns?: number;
  readonly parentCeiling?: RoleParentCeiling;
}

export interface WorkflowAgentResult<T = unknown> {
  readonly output: T;
  readonly text: string;
  readonly convId: string;
  readonly costUsd: number;
  readonly tokensUsed: number;
}

export interface WorkflowShellOptions {
  readonly stepKey?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly allowNonZeroExit?: boolean;
}

export interface WorkflowShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cwd: string;
}

export interface WorkflowWorktreeOptions {
  readonly name: string;
  readonly baseRef?: string;
  readonly stepKey?: string;
}

export interface WorkflowWorktreeContext extends WorkflowContext {
  readonly worktreePath: string;
  readonly branch: string;
  readonly env: ExecutionEnv;
}

export interface WorkflowParallelTaskSpec {
  readonly name?: string;
  readonly role?: string;
  readonly prompt?: string;
  readonly inputs?: Record<string, unknown>;
}

export interface WorkflowPipelineStageSpec {
  readonly id?: string;
  readonly name?: string;
  readonly slug?: string;
  readonly role?: string;
  readonly prompt?: string;
  readonly skillContent?: string;
  readonly command?: string;
  readonly run?: (ctx: WorkflowContext, input: unknown) => Promise<unknown>;
}

export interface WorkflowContext {
  readonly runId: string;
  readonly cwd: string;
  readonly warnings: readonly WorkflowBudgetWarning[];
  readonly step: <T = unknown>(
    stepKey: string,
    input: unknown,
    execute: () => Promise<{
      readonly value: T;
      readonly childConvId?: string;
      readonly costUsd?: number;
      readonly tokensUsed?: number;
    }>,
    kind?: string,
  ) => Promise<T>;
  readonly agent: <T = unknown>(
    prompt: string,
    options?: WorkflowAgentOptions,
  ) => Promise<WorkflowAgentResult<T>>;
  readonly agentCreate: (
    options?: Omit<WorkflowAgentOptions, "schema" | "maxRepairTurns">,
  ) => Promise<string>;
  readonly agentSend: <T = unknown>(
    convId: string,
    prompt: string,
    options?: WorkflowAgentOptions,
  ) => Promise<WorkflowAgentResult<T>>;
  readonly parallel: <T = unknown>(
    tasks: readonly ((ctx: WorkflowContext) => Promise<T>)[],
    options?: { readonly stepKey?: string },
  ) => Promise<T[]>;
  readonly pipeline: (
    stages: readonly WorkflowPipelineStageSpec[],
    initialInput?: unknown,
    options?: { readonly stepKey?: string },
  ) => Promise<unknown>;
  readonly withWorktree: <T = unknown>(
    options: WorkflowWorktreeOptions,
    fn: (wtCtx: WorkflowWorktreeContext) => Promise<T>,
  ) => Promise<T>;
  readonly checkpoint: (
    name: string,
    payload?: Record<string, unknown>,
  ) => Promise<CheckpointDecision>;
  readonly shell: (
    command: string,
    options?: WorkflowShellOptions,
  ) => Promise<WorkflowShellResult>;
  readonly getTotals: () => WorkflowUsageTotals;
}

export interface WorkflowFunctionDefinition<
  TInput = unknown,
  TOutput = unknown,
> {
  readonly name: string;
  readonly version?: number;
  readonly description?: string;
  readonly execute: (ctx: WorkflowContext, input: TInput) => Promise<TOutput>;
}

export interface ReviewLoopInput {
  readonly task: string;
  readonly maxRounds?: number;
  readonly shellGate?: string;
  readonly criteria?: string;
  readonly developerRole?: string;
  readonly reviewerRole?: string;
}

export interface ReviewerVerdict {
  readonly approved: boolean;
  readonly summary: string;
  readonly issues?: readonly string[];
}

export interface ReviewLoopOutput {
  readonly approved: boolean;
  readonly rounds: number;
  readonly summary: string;
  readonly issues?: readonly string[];
  readonly lastDeveloperOutput: string;
}

export interface SubagentRecord {
  readonly agentId: string;
  readonly parentConvId?: string;
  readonly convId?: ConversationId | string;
  readonly role: string;
  readonly model?: string;
  readonly thinkingLevel?: AgentThinkingLevel;
  readonly prompt: string;
  readonly workspace: "inherit" | "share" | "branch";
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly depth?: number;
  readonly status: "running" | "completed" | "failed" | "stopped";
  readonly output?: string;
  readonly structuredOutput?: unknown;
  readonly error?: string;
  readonly costUsd?: number;
  readonly tokensUsed?: number;
  readonly maxTurns?: number;
  readonly maxCostUsd?: number;
  readonly timeoutMs?: number;
  readonly wakeParent?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SubagentDiffResult {
  readonly agentId: string;
  readonly workspace: "inherit" | "share" | "branch";
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly status: string;
  readonly diff: string;
  readonly changedFiles: readonly string[];
}

export interface SubagentWaitResult {
  readonly mode: "all" | "any";
  readonly timedOut: boolean;
  readonly completed: readonly string[];
  readonly pending: readonly string[];
  readonly results: Record<string, SubagentRecord>;
}
