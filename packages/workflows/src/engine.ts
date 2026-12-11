import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  arr,
  BACKGROUND_CONTEXT,
  bool,
  type Context,
  type ConversationId,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  type Extension,
  GenerationTask,
  type Harness,
  hook,
  int,
  type JsonObject,
  type JsonValue,
  lit,
  type ModelRef,
  num,
  obj,
  opt,
  type Schema,
  str,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
  ToolTask,
  union,
  unknown,
  UsageDoc,
} from "@harsi/core";
import { guardToolCommand } from "@harsi/guardrails";
import {
  type ResolvedRoleProfile,
  type RoleParentCeiling,
  type RolesResolverController,
} from "@harsi/roles";
import type { ReplExtensionController } from "@harsi/repl";
import {
  type ActiveAgentSchemaState,
  type AgentRunnerSharedState,
  createAgentRunnerSharedState,
  runWorkflowAgent,
  toJsonValue,
  validateWorkflowResultArgs,
} from "./agent-runner.js";
import { checkWorkflowBudgets, extractUsageTotals } from "./budgets.js";
import { computeInputDigest, WorkflowJournal } from "./journal.js";
import { executeReviewLoop } from "./review-loop.js";
import {
  type AgentThinkingLevel,
  type CheckpointDecision,
  type ReviewLoopInput,
  type SubagentDiffResult,
  type SubagentRecord,
  type SubagentWaitResult,
  type WorkflowAgentOptions,
  type WorkflowAgentResult,
  type WorkflowBudgetConfig,
  type WorkflowBudgetWarning,
  WorkflowCheckpointRejectedError,
  type WorkflowContext,
  type WorkflowFunctionDefinition,
  type WorkflowHandle,
  type WorkflowParallelTaskSpec,
  type WorkflowPipelineStageSpec,
  type WorkflowShellOptions,
  type WorkflowShellResult,
  type WorkflowWorktreeContext,
  type WorkflowWorktreeOptions,
} from "./types.js";
import { createWorkflowWorktree } from "./worktree.js";

const execFileAsync = promisify(execFile);

class PauseForCheckpointControl extends Error {
  readonly checkpointKey: string;
  readonly checkpointName: string;
  readonly payload: Record<string, unknown> | undefined;

  constructor(
    checkpointKey: string,
    checkpointName: string,
    payload?: Record<string, unknown>,
  ) {
    super(`Workflow parked at checkpoint '${checkpointName}' (${checkpointKey})`);
    this.name = "PauseForCheckpointControl";
    this.checkpointKey = checkpointKey;
    this.checkpointName = checkpointName;
    this.payload = payload;
  }
}

export const CheckpointDecisionSignal = defineSignal({
  name: "harsi.workflow.checkpoint_decision",
  version: 1,
  schema: obj({
    decision: union([lit("approve"), lit("reject"), lit("edit")]),
    editedPayload: opt(unknown()),
    reason: opt(str()),
  }),
});

export interface WorkflowTaskInput {
  readonly runId: string;
  readonly workflowName: string;
  readonly input: JsonValue;
  readonly parentConvId?: string;
  readonly wakeParent: boolean;
  readonly budget?: WorkflowBudgetConfig;
}

export interface WorkflowTaskState {
  readonly phase: "run";
  readonly runId: string;
  readonly workflowName: string;
  readonly parkedCheckpointKey?: string;
  readonly parkedCheckpointName?: string;
}

export interface WorkflowTaskOutcome {
  readonly runId: string;
  readonly status: "completed" | "failed";
  readonly result?: JsonValue;
  readonly error?: string;
}

export interface WorkflowsEngineOptions {
  readonly piHome: string;
  readonly repoDir: string;
  readonly agentsHome?: string;
  readonly journalDbPath?: string;
  readonly defaultModel: ModelRef;
  readonly defaultBudget?: WorkflowBudgetConfig;
  readonly maxSubagentDepth?: number;
  readonly maxConcurrentAgents?: number;
  readonly repl?: ReplExtensionController;
  readonly roles?: RolesResolverController;
  readonly harness?: Harness;
  readonly onBudgetWarning?: (warning: WorkflowBudgetWarning) => void;
}

export interface StartWorkflowOptions {
  readonly runId?: string;
  readonly workflowName: string;
  readonly input?: unknown;
  readonly parentConvId?: string;
  readonly wakeParent?: boolean;
  readonly budget?: WorkflowBudgetConfig;
  readonly toolApi?: ToolExecutionApi;
}

interface InternalSubagentEntry {
  record: SubagentRecord;
  schema?: Schema;
  parentCeiling?: RoleParentCeiling;
  worktreeCleanup?: () => Promise<void>;
  promise?: Promise<void>;
}

function toConvId(id: string | number): ConversationId {
  return Number(id) as ConversationId;
}

function toTaskId<R>(id: string | number): TaskId<R> {
  return Number(id) as TaskId<R>;
}

const ALWAYS_ALLOWED_WORKFLOW_TOOLS = new Set([
  "workflow_result",
  "tool_search",
  "roles.list",
  "roles.inspect",
  "roles.use",
]);

function mapHostToolToRoleCapability(toolName: string): string | undefined {
  switch (toolName) {
    case "read":
    case "write":
    case "edit":
    case "bash":
    case "sh_exec":
      return "bash";
    case "glob":
    case "find":
    case "grep":
    case "ls":
      return toolName;
    case "fs.read":
      return "read";
    case "fs.write":
      return "write";
    case "fs.edit":
      return "edit";
    case "fs.glob":
      return "glob";
    case "fs.grep":
      return "grep";
    case "fs.ls":
      return "ls";
    case "sh.run":
    case "sh.spawn_bg":
      return "bash";
    default:
      return undefined;
  }
}

export class WorkflowsEngine {
  readonly journal: WorkflowJournal;
  readonly extension: Extension;
  readonly workflowResultTool: ToolRegistration;
  readonly workflowTask: ReturnType<
    typeof defineTask<WorkflowTaskInput, WorkflowTaskState, WorkflowTaskOutcome>
  >;

  private readonly piHome: string;
  private readonly repoDir: string;
  private readonly agentsHome: string | undefined;
  private readonly defaultModel: ModelRef;
  private readonly defaultBudget: WorkflowBudgetConfig | undefined;
  private readonly maxSubagentDepth: number;
  private readonly maxConcurrentAgents: number;
  private readonly repl: ReplExtensionController | undefined;
  private readonly roles: RolesResolverController | undefined;
  private readonly onBudgetWarning:
    | ((warning: WorkflowBudgetWarning) => void)
    | undefined;

  private harness: Harness | undefined;
  private readonly sharedState: AgentRunnerSharedState =
    createAgentRunnerSharedState();
  private readonly workflowFunctions = new Map<
    string,
    WorkflowFunctionDefinition<unknown, unknown>
  >();
  private readonly activeTasksByRun = new Map<
    string,
    { readonly taskId: TaskId<WorkflowTaskOutcome>; readonly promise: Promise<WorkflowTaskOutcome> }
  >();
  private readonly wokenRuns = new Set<string>();
  private readonly subagents = new Map<string, InternalSubagentEntry>();
  private readonly subagentListeners = new Set<() => void>();
  private subagentSeq = 0;

  private notifySubagentListeners(): void {
    for (const listener of this.subagentListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  /** List all managed subagents tracked by this engine. */
  listSubagents(): readonly SubagentRecord[] {
    return [...this.subagents.values()].map((e) => e.record);
  }

  /** Look up a single managed subagent by agentId (e.g. `sub_1`). */
  getSubagent(agentId: string): SubagentRecord | undefined {
    return this.subagents.get(agentId)?.record;
  }

  /** Subscribe to subagent lifecycle transitions (spawn, update, finish, stop, steer, retry). */
  subscribeSubagents(listener: () => void): () => void {
    this.subagentListeners.add(listener);
    return () => {
      this.subagentListeners.delete(listener);
    };
  }

  constructor(options: WorkflowsEngineOptions) {
    this.piHome = path.resolve(options.piHome);
    this.repoDir = path.resolve(options.repoDir);
    this.agentsHome = options.agentsHome;
    const dbPath =
      options.journalDbPath ??
      path.join(this.piHome, "run", "workflows.sqlite");
    this.journal = new WorkflowJournal(dbPath);
    this.defaultModel = options.defaultModel;
    this.defaultBudget = options.defaultBudget;
    this.maxSubagentDepth = Math.max(1, options.maxSubagentDepth ?? 3);
    this.maxConcurrentAgents = Math.max(1, options.maxConcurrentAgents ?? 6);
    this.repl = options.repl;
    this.roles = options.roles;
    this.harness = options.harness;
    this.onBudgetWarning = options.onBudgetWarning;

    // Hydrate durable subagents from SQLite and recover sequence counter.
    this.journal.markStaleRunningSubagents();
    for (const persisted of this.journal.listSubagents()) {
      this.subagents.set(persisted.agentId, { record: persisted });
      const match = /^sub_(\d+)$/.exec(persisted.agentId);
      if (match) {
        const seq = Number(match[1]);
        if (Number.isFinite(seq) && seq > this.subagentSeq) {
          this.subagentSeq = seq;
        }
      }
    }

    // Register built-in starter workflow functions
    this.registerBuiltins();

    this.workflowResultTool = defineTool({
      name: "workflow_result",
      description:
        "Submit the final schema-validated structured workflow result for this agent step.",
      parameters: obj({}, { open: true }),
      deferred: true,
      execute: async (args, api) => {
        const convKey = String(api.conversationId);
        const state = this.sharedState.schemaStates.get(convKey);
        if (!state) {
          return {
            output: [
              {
                type: "text",
                text: "workflow_result called outside a schema-validated workflow agent step.",
              },
            ],
            structuredOutput: toJsonValue(args),
            control: { terminate: true },
          };
        }

        const validation = validateWorkflowResultArgs(state, args as JsonObject);
        if (validation.ok) {
          state.capturedResult = validation.value;
          state.lastErrors = [];
          return {
            output: [{ type: "text", text: "workflow_result validated and recorded." }],
            structuredOutput: toJsonValue(validation.value),
            control: { terminate: true },
          };
        }

        state.invalidAttempts += 1;
        state.lastErrors = [...validation.errors];
        const msg = `Invalid workflow_result: ${validation.errors.join("; ")}`;
        const exhausted =
          state.repairTurns + state.invalidAttempts > state.maxRepairTurns;
        return {
          output: [{ type: "text", text: msg }],
          isError: true,
          ...(exhausted ? { control: { terminate: true } } : {}),
        };
      },
    });

    this.workflowTask = defineTask<
      WorkflowTaskInput,
      WorkflowTaskState,
      WorkflowTaskOutcome
    >({
      name: "harsi.workflow.run",
      version: 1,
      initial: (input) => ({
        phase: "run",
        runId: input.runId,
        workflowName: input.workflowName,
      }),
      phases: {
        run: async (task, runtime, context) => {
          const { runId, workflowName, input, parentConvId, budget } = task.input;
          this.journal.createOrResumeRun({
            runId,
            workflowName,
            ...(parentConvId !== undefined ? { parentConvId } : {}),
            input,
            taskId: String(runtime.taskId),
          });
          this.journal.updateRun(runId, {
            status: "running",
            taskId: String(runtime.taskId),
          });

          const fnDef = this.workflowFunctions.get(workflowName);
          if (!fnDef) {
            const errMsg = `Unknown workflow function '${workflowName}'`;
            this.journal.updateRun(runId, {
              status: "failed",
              error: { message: errMsg },
            });
            await this.injectWfResult(parentConvId, runId, workflowName, "failed", undefined, errMsg);
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: {
                  status: "failed",
                  error: { message: errMsg },
                },
              }),
              context,
            );
            return;
          }

          const effectiveBudget = budget ?? this.defaultBudget;
          const emittedSoftKeys = new Set<string>();
          const warnings: WorkflowBudgetWarning[] = [];

          const wfCtx = this.createWorkflowContext({
            runId,
            cwd: this.repoDir,
            ...(parentConvId !== undefined ? { parentConvId } : {}),
            ...(effectiveBudget !== undefined ? { budget: effectiveBudget } : {}),
            emittedSoftKeys,
            warnings,
            readSignal: async (checkpointKey) =>
              runtime.readSignal(CheckpointDecisionSignal, checkpointKey, context),
            ctx: context,
          });

          try {
            const output = await fnDef.execute(wfCtx, input);
            this.journal.updateRun(runId, {
              status: "completed",
              result: output ?? null,
            });
            await this.injectWfResult(
              parentConvId,
              runId,
              workflowName,
              "completed",
              output,
              undefined,
            );
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: {
                  status: "completed",
                  result: {
                    runId,
                    status: "completed",
                    result: toJsonValue(output ?? null),
                  },
                },
              }),
              context,
            );
          } catch (err) {
            if (err instanceof PauseForCheckpointControl) {
              this.journal.updateRun(runId, { status: "parked" });
              await runtime.commit(
                () => ({
                  status: "sleeping",
                  checkpoint: {
                    ...task.state.checkpoint,
                    phase: "run",
                    parkedCheckpointKey: err.checkpointKey,
                    parkedCheckpointName: err.checkpointName,
                  },
                  signals: [CheckpointDecisionSignal.key(err.checkpointKey)],
                }),
                context,
              );
              return;
            }

            const errMsg = err instanceof Error ? err.message : String(err);
            const errName = err instanceof Error ? err.name : "Error";
            this.journal.updateRun(runId, {
              status: "failed",
              error: { name: errName, message: errMsg },
            });
            await this.injectWfResult(
              parentConvId,
              runId,
              workflowName,
              "failed",
              undefined,
              errMsg,
            );
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: {
                  status: "failed",
                  error: {
                    message: errMsg,
                    detail: { name: errName, runId },
                  },
                },
              }),
              context,
            );
          }
        },
      },
      abort: async (task, runtime, context) => {
        this.journal.updateRun(task.input.runId, {
          status: "aborted",
          error: { message: "Workflow task aborted" },
        });
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "aborted",
              reason: "Workflow task aborted",
            },
          }),
          context,
        );
      },
    });

    const generationHook = hook(GenerationTask, {
      onYield: async (_answer, api) => {
        const state = this.sharedState.schemaStates.get(String(api.conversationId));
        if (!state || state.capturedResult !== undefined) {
          return undefined;
        }
        const used = state.repairTurns + state.invalidAttempts;
        if (used >= state.maxRepairTurns) {
          return undefined;
        }
        state.repairTurns += 1;
        return {
          kind: "continue" as const,
          continue: [
            {
              type: "text" as const,
              text: `You ended without calling \`workflow_result\`. Call \`workflow_result\` now with valid JSON matching the required schema (repair attempt ${state.repairTurns} of ${state.maxRepairTurns}).`,
            },
          ],
        };
      },
    });

    const toolHook = hook(ToolTask, {
      beforeTool: async (call, api) => {
        const convKey = String(api.conversationId);
        const role = this.sharedState.conversationRoles.get(convKey);
        if (!role) {
          return undefined;
        }
        if (ALWAYS_ALLOWED_WORKFLOW_TOOLS.has(call.name)) {
          return undefined;
        }
        if (call.name === "repl_exec") {
          return undefined;
        }
        const mapped = mapHostToolToRoleCapability(call.name) ?? call.name;
        if (!role.allowedTools.includes(mapped)) {
          return {
            block: `Tool '${call.name}' is not permitted for workflow agent role '${role.name}'`,
          };
        }
        return undefined;
      },
    });

    const wfTools = this.buildWfAndSubagentTools();

    this.extension = defineExtension({
      name: "harsi-workflows",
      tools: [this.workflowResultTool, ...wfTools],
      hooks: [generationHook, toolHook],
      tasks: [this.workflowTask],
    });
  }

  attachHarness(harness: Harness): void {
    this.harness = harness;
  }

  defineWorkflowFunction<TInput = unknown, TOutput = unknown>(
    definition: WorkflowFunctionDefinition<TInput, TOutput>,
  ): void {
    this.workflowFunctions.set(
      definition.name,
      definition as WorkflowFunctionDefinition<unknown, unknown>,
    );
  }

  /**
   * Execute a workflow function directly (used by crash/resume replay tests and
   * synchronous host callers) against the SQLite `WorkflowJournal`.
   */
  async executeDirect<TOutput = unknown>(params: {
    readonly runId: string;
    readonly workflowName: string;
    readonly input?: unknown;
    readonly parentConvId?: string;
    readonly budget?: WorkflowBudgetConfig;
  }): Promise<TOutput> {
    const fnDef = this.workflowFunctions.get(params.workflowName);
    if (!fnDef) {
      throw new Error(`Unknown workflow function '${params.workflowName}'`);
    }

    this.journal.createOrResumeRun({
      runId: params.runId,
      workflowName: params.workflowName,
      ...(params.parentConvId !== undefined ? { parentConvId: params.parentConvId } : {}),
      input: params.input,
    });
    this.journal.updateRun(params.runId, { status: "running" });

    const effectiveBudget = params.budget ?? this.defaultBudget;
    const emittedSoftKeys = new Set<string>();
    const warnings: WorkflowBudgetWarning[] = [];

    const wfCtx = this.createWorkflowContext({
      runId: params.runId,
      cwd: this.repoDir,
      ...(params.parentConvId !== undefined ? { parentConvId: params.parentConvId } : {}),
      ...(effectiveBudget !== undefined ? { budget: effectiveBudget } : {}),
      emittedSoftKeys,
      warnings,
      readSignal: async () => undefined,
      ctx: BACKGROUND_CONTEXT,
    });

    try {
      const output = (await fnDef.execute(wfCtx, params.input)) as TOutput;
      this.journal.updateRun(params.runId, {
        status: "completed",
        result: output ?? null,
      });
      return output;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.journal.updateRun(params.runId, {
        status: "failed",
        error: {
          name: err instanceof Error ? err.name : "Error",
          message: errMsg,
        },
      });
      throw err;
    }
  }

  /**
   * Enqueue a durable `WorkflowTask` and return a non-blocking `WorkflowHandle`
   * immediately.
   */
  async startWorkflow(
    options: StartWorkflowOptions,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<WorkflowHandle> {
    const harness = this.requireHarness();
    const runId = options.runId ?? `wf_${randomUUID().slice(0, 12)}`;
    const wakeParent = options.wakeParent ?? true;
    const taskInput: WorkflowTaskInput = {
      runId,
      workflowName: options.workflowName,
      input: toJsonValue(options.input ?? {}),
      ...(options.parentConvId !== undefined
        ? { parentConvId: options.parentConvId }
        : {}),
      wakeParent,
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
    };

    this.journal.createOrResumeRun({
      runId,
      workflowName: options.workflowName,
      ...(options.parentConvId !== undefined ? { parentConvId: options.parentConvId } : {}),
      input: options.input ?? {},
    });

    let taskId: TaskId<WorkflowTaskOutcome>;
    if (options.toolApi) {
      let created!: TaskId<WorkflowTaskOutcome>;
      await options.toolApi.commit(async (tx) => {
        created = await tx.createTask(this.workflowTask, taskInput, {
          ownership: { kind: "conversation" },
          background: true,
        });
      }, ctx);
      taskId = created;
    } else {
      const targetConv = options.parentConvId
        ? await harness.conversation(toConvId(options.parentConvId), ctx)
        : await harness.root(ctx);
      if (!targetConv) {
        throw new Error(`Parent conversation not found: ${options.parentConvId}`);
      }
      let created!: TaskId<WorkflowTaskOutcome>;
      await targetConv.commit(async (tx) => {
        created = await tx.createTask(this.workflowTask, taskInput, {
          ownership: { kind: "conversation" },
          background: true,
        });
      }, ctx);
      taskId = created;
    }

    this.journal.updateRun(runId, { taskId: String(taskId) });

    const waitPromise = harness
      .waitForTask(taskId, BACKGROUND_CONTEXT)
      .then(async (settled) => {
        const outcome = settled.state.outcome;
        const finalOutcome: WorkflowTaskOutcome =
          outcome.status === "completed"
            ? outcome.result
            : {
                runId,
                status: "failed",
                error:
                  outcome.status === "failed"
                    ? outcome.error.message
                    : "Workflow aborted",
              };

        if (
          wakeParent &&
          options.parentConvId &&
          !this.wokenRuns.has(runId)
        ) {
          this.wokenRuns.add(runId);
          await this.wakeParentConversation(
            options.parentConvId,
            runId,
            options.workflowName,
            finalOutcome,
          );
        }
        return finalOutcome;
      });

    this.activeTasksByRun.set(runId, { taskId, promise: waitPromise });

    return {
      run_id: runId,
      status: "running",
      name: options.workflowName,
      taskId: String(taskId),
    };
  }

  async waitForRun(runId: string): Promise<WorkflowTaskOutcome> {
    const active = this.activeTasksByRun.get(runId);
    if (active) {
      return active.promise;
    }
    const run = this.journal.getRun(runId);
    if (!run) {
      throw new Error(`Workflow run not found: ${runId}`);
    }
    if (run.taskId && this.harness) {
      const settled = await this.harness.waitForTask(
        toTaskId<WorkflowTaskOutcome>(run.taskId),
        BACKGROUND_CONTEXT,
      );
      const outcome = settled.state.outcome;
      if (outcome.status === "completed") {
        return outcome.result;
      }
      return {
        runId,
        status: "failed",
        error:
          outcome.status === "failed"
            ? outcome.error.message
            : "Workflow aborted",
      };
    }
    return {
      runId,
      status: run.status === "failed" || run.status === "aborted" ? "failed" : "completed",
      ...(run.resultJson !== null ? { result: JSON.parse(run.resultJson) as JsonValue } : {}),
      ...(run.errorJson !== null ? { error: run.errorJson } : {}),
    };
  }

  /**
   * Deliver a `CheckpointDecisionSignal` (`approve | reject | edit`) to a
   * parked `WorkflowTask` checkpoint.
   */
  async resolveCheckpoint(
    runId: string,
    checkpointNameOrKey: string,
    decision: CheckpointDecision,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ readonly signalResult: string; readonly checkpointKey: string }> {
    const harness = this.requireHarness();
    const run = this.journal.getRun(runId);
    if (!run || !run.taskId) {
      throw new Error(`Workflow run or task not found for checkpoint resolution: ${runId}`);
    }

    const steps = this.journal.listSteps(runId);
    const parked = steps.find(
      (s) =>
        s.status === "parked" &&
        (s.stepKey === checkpointNameOrKey ||
          s.stepKey === `checkpoint:${checkpointNameOrKey}` ||
          s.stepKey.endsWith(`:${checkpointNameOrKey}`)),
    );
    const checkpointKey = parked?.stepKey ?? `checkpoint:${checkpointNameOrKey}`;

    const signalResult = await harness.signal(
      toTaskId<WorkflowTaskOutcome>(run.taskId),
      CheckpointDecisionSignal,
      checkpointKey,
      {
        decision: decision.decision,
        ...(decision.editedPayload !== undefined
          ? { editedPayload: toJsonValue(decision.editedPayload) }
          : {}),
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      },
      ctx,
    );

    return { signalResult, checkpointKey };
  }

  async close(): Promise<void> {
    for (const entry of this.subagents.values()) {
      if (entry.worktreeCleanup) {
        await entry.worktreeCleanup().catch(() => undefined);
      }
    }
    this.journal.close();
  }

  private requireHarness(): Harness {
    if (!this.harness) {
      throw new Error(
        "WorkflowsEngine has no Harness attached; call engine.attachHarness(harness) after Harness.open()",
      );
    }
    return this.harness;
  }

  private async injectWfResult(
    parentConvId: string | undefined,
    runId: string,
    workflowName: string,
    status: "completed" | "failed",
    result: unknown,
    error: string | undefined,
  ): Promise<void> {
    if (!parentConvId || !this.repl) {
      return;
    }
    const record: Record<string, unknown> = {
      run_id: runId,
      name: workflowName,
      status,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    const sup = this.repl.getSupervisor(parentConvId);
    await sup.configure({
      wfResults: { [runId]: record },
    });
  }

  private async wakeParentConversation(
    parentConvId: string,
    runId: string,
    workflowName: string,
    outcome: WorkflowTaskOutcome,
  ): Promise<void> {
    if (!this.harness) {
      return;
    }
    const conv = await this.harness.conversation(
      toConvId(parentConvId),
      BACKGROUND_CONTEXT,
    );
    if (!conv) {
      return;
    }
    const statusText =
      outcome.status === "completed"
        ? `Workflow '${workflowName}' (${runId}) completed. Its structured output is available in \`_wf_results[${JSON.stringify(runId)}]\`.`
        : `Workflow '${workflowName}' (${runId}) failed (${outcome.error ?? "unknown error"}). Details are in \`_wf_results[${JSON.stringify(runId)}]\`.`;

    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: statusText }],
        whenBusy: "followUp",
        onAbort: "keep",
      },
      BACKGROUND_CONTEXT,
    );
  }

  private persistSubagent(record: SubagentRecord): void {
    try {
      this.journal.upsertSubagent(record);
    } catch {
      // Ignore persistence errors if journal is already closed during shutdown
    }
    this.notifySubagentListeners();
  }

  private countActiveSubagents(): number {
    let count = 0;
    for (const entry of this.subagents.values()) {
      if (entry.record.status === "running") {
        count += 1;
      }
    }
    return count;
  }

  private getSubagentDepth(parentConvId: string | undefined): number {
    if (!parentConvId) {
      return 1;
    }
    for (const entry of this.subagents.values()) {
      if (
        entry.record.convId !== undefined &&
        String(entry.record.convId) === parentConvId
      ) {
        return (entry.record.depth ?? 1) + 1;
      }
    }
    return 1;
  }

  private async resolveParentCeiling(
    parentConvId: string | undefined,
  ): Promise<RoleParentCeiling | undefined> {
    if (!parentConvId) {
      return undefined;
    }
    let parentRole = this.sharedState.conversationRoles.get(parentConvId);
    if (!parentRole && this.roles) {
      parentRole = await this.roles.getActiveRole(parentConvId).catch(() => undefined);
    }
    if (!parentRole) {
      return undefined;
    }
    return {
      tools: [...parentRole.allowedTools],
      skills: [...parentRole.allowedSkills],
      extensions: [...parentRole.allowedExtensions],
      namespaces: [...parentRole.allowedNamespaces],
    };
  }

  private async injectSubagentResult(record: SubagentRecord): Promise<void> {
    if (!record.parentConvId || !this.repl) {
      return;
    }
    try {
      const sup = this.repl.getSupervisor(record.parentConvId);
      await sup.configure({
        subagentResults: {
          [record.agentId]: toJsonValue(record),
        },
      });
    } catch {
      // Ignore REPL injection errors if parent supervisor is closed
    }
  }

  private async wakeParentForSubagent(record: SubagentRecord): Promise<void> {
    if (!record.wakeParent || !record.parentConvId || !this.harness) {
      return;
    }
    try {
      const conv = await this.harness.conversation(
        toConvId(record.parentConvId),
        BACKGROUND_CONTEXT,
      );
      if (!conv) {
        return;
      }
      const statusText =
        record.status === "completed"
          ? `Subagent '${record.agentId}' (role: ${record.role}) completed. Result is available in \`_subagent_results[${JSON.stringify(record.agentId)}]\`.`
          : `Subagent '${record.agentId}' (role: ${record.role}) ${record.status}${record.error ? `: ${record.error}` : ""}. Details are in \`_subagent_results[${JSON.stringify(record.agentId)}]\`.`;
      await conv.submit(
        {
          type: "input",
          content: [{ type: "text", text: statusText }],
          whenBusy: "followUp",
          onAbort: "keep",
        },
        BACKGROUND_CONTEXT,
      );
    } catch {
      // Ignore wake errors if parent conversation is gone
    }
  }

  private registerBuiltins(): void {
    this.defineWorkflowFunction<ReviewLoopInput, unknown>({
      name: "review_loop",
      execute: (wfCtx, input) => executeReviewLoop(wfCtx, input),
    });
    this.defineWorkflowFunction<ReviewLoopInput, unknown>({
      name: "reviewLoop",
      execute: (wfCtx, input) => executeReviewLoop(wfCtx, input),
    });

    this.defineWorkflowFunction<
      { readonly role: string; readonly prompt: string; readonly inputs?: unknown },
      unknown
    >({
      name: "__wf_agent__",
      execute: async (wfCtx, input) => {
        const promptText = input.inputs
          ? `${input.prompt}\n\nInputs:\n${JSON.stringify(input.inputs)}`
          : input.prompt;
        const res = await wfCtx.agent(promptText, { role: input.role });
        return res.output;
      },
    });

    this.defineWorkflowFunction<
      { readonly stages: readonly WorkflowPipelineStageSpec[]; readonly inputs?: unknown },
      unknown
    >({
      name: "__wf_pipeline__",
      execute: async (wfCtx, input) => wfCtx.pipeline(input.stages, input.inputs),
    });
  }

  private createWorkflowContext(params: {
    readonly runId: string;
    readonly cwd: string;
    readonly parentConvId?: string;
    readonly budget?: WorkflowBudgetConfig;
    readonly emittedSoftKeys: Set<string>;
    readonly warnings: WorkflowBudgetWarning[];
    readonly readSignal: (
      checkpointKey: string,
    ) => Promise<{ readonly kind: "value"; readonly value: CheckpointDecision } | { readonly kind: "expired" } | undefined>;
    readonly ctx: Context;
    readonly prefix?: string;
    readonly parentCeiling?: RoleParentCeiling;
    readonly onChildConversation?: (convId: string) => void;
  }): WorkflowContext {
    let stepSeq = 0;
    const nextKey = (kind: string, explicitKey?: string): string => {
      if (explicitKey) {
        return params.prefix ? `${params.prefix}/${explicitKey}` : explicitKey;
      }
      stepSeq += 1;
      const base = `${kind}:${stepSeq}`;
      return params.prefix ? `${params.prefix}/${base}` : base;
    };

    const assertBudgetAfterStep = (stepKey: string): void => {
      const totals = this.journal.recomputeRunTotals(params.runId);
      checkWorkflowBudgets({
        runId: params.runId,
        stepKey,
        totals,
        ...(params.budget !== undefined ? { budget: params.budget } : {}),
        emittedSoftKeys: params.emittedSoftKeys,
        warnings: params.warnings,
        ...(this.onBudgetWarning !== undefined
          ? { onWarning: this.onBudgetWarning }
          : {}),
      });
    };

    const runAgentStep = async <T = unknown>(
      prompt: string,
      options?: WorkflowAgentOptions,
    ): Promise<WorkflowAgentResult<T>> => {
      const stepKey = nextKey("agent", options?.stepKey);
      const digestInput = {
        kind: "agent",
        prompt,
        role: options?.role ?? "scout",
        model: options?.model ?? null,
        cwd: options?.cwd ?? params.cwd,
        hasSchema: options?.schema !== undefined,
      };
      const outcome = await this.journal.runStep<WorkflowAgentResult<T>>({
        runId: params.runId,
        stepKey,
        kind: "agent",
        input: digestInput,
        execute: async () => {
          const harness = this.requireHarness();
          this.subagentSeq += 1;
          const agentId = `wf_sub_${this.subagentSeq}`;
          const startedAt = Date.now();
          const defaultModelLabel = `${this.defaultModel.provider}/${this.defaultModel.modelId}`;
          const wfEntry: InternalSubagentEntry = {
            record: {
              agentId,
              role: options?.role ?? "scout",
              model: options?.model ?? defaultModelLabel,
              prompt,
              workspace: "inherit",
              status: "running",
              createdAt: startedAt,
              updatedAt: startedAt,
            },
          };
          this.subagents.set(agentId, wfEntry);
          this.notifySubagentListeners();
          try {
            const res = await runWorkflowAgent<T>({
              harness,
              ctx: params.ctx,
              piHome: this.piHome,
              repoDir: this.repoDir,
              ...(this.agentsHome !== undefined ? { agentsHome: this.agentsHome } : {}),
              defaultCwd: options?.cwd ?? params.cwd,
              defaultModel: this.defaultModel,
              workflowResultTool: this.workflowResultTool,
              sharedState: this.sharedState,
              prompt,
              ...(options !== undefined ? { options } : {}),
              ...(params.parentCeiling !== undefined
                ? { parentCeiling: params.parentCeiling }
                : {}),
              onConversationCreated: (convId) => {
                params.onChildConversation?.(convId);
                const roleProfile = this.sharedState.conversationRoles.get(convId);
                if (roleProfile && this.roles) {
                  this.roles.setConversationRole(convId, roleProfile);
                }
                wfEntry.record = {
                  ...wfEntry.record,
                  convId,
                  ...(roleProfile?.model ? { model: roleProfile.model } : {}),
                  updatedAt: Date.now(),
                };
                this.notifySubagentListeners();
              },
              onReplConfigure: async (convId, roleProfile: ResolvedRoleProfile) => {
                if (this.repl) {
                  await this.repl.getSupervisor(convId, options?.cwd ?? params.cwd).configure({
                    allowedNamespaces: roleProfile.allowedNamespaces,
                    allowedTools: roleProfile.allowedReplTools,
                    readOnly: roleProfile.workspaceReadOnly,
                  });
                }
              },
            });
            wfEntry.record = {
              ...wfEntry.record,
              convId: res.convId,
              status: "completed",
              output: res.text,
              costUsd: res.costUsd,
              tokensUsed: res.tokensUsed,
              updatedAt: Date.now(),
            };
            this.notifySubagentListeners();
            return {
              value: res,
              childConvId: res.convId,
              costUsd: res.costUsd,
              tokensUsed: res.tokensUsed,
            };
          } catch (err) {
            wfEntry.record = {
              ...wfEntry.record,
              status: "failed",
              error: err instanceof Error ? err.message : String(err),
              updatedAt: Date.now(),
            };
            this.notifySubagentListeners();
            throw err;
          }
        },
      });
      assertBudgetAfterStep(stepKey);
      return outcome.value;
    };

    const wfCtx: WorkflowContext = {
      runId: params.runId,
      cwd: params.cwd,
      warnings: params.warnings,

      step: async <T = unknown>(
        rawStepKey: string,
        input: unknown,
        execute: () => Promise<{
          readonly value: T;
          readonly childConvId?: string;
          readonly costUsd?: number;
          readonly tokensUsed?: number;
        }>,
        kind = "custom",
      ): Promise<T> => {
        const stepKey = nextKey(kind, rawStepKey);
        const outcome = await this.journal.runStep<T>({
          runId: params.runId,
          stepKey,
          kind,
          input,
          execute,
        });
        assertBudgetAfterStep(stepKey);
        return outcome.value;
      },

      agent: runAgentStep,

      agentCreate: async (options) => {
        const stepKey = nextKey("agent_create");
        const roleName = options?.role ?? "scout";
        const effectiveCwd = options?.cwd ?? params.cwd;
        const res = await this.journal.runStep<{ readonly convId: string }>({
          runId: params.runId,
          stepKey,
          kind: "agent_create",
          input: { role: roleName, cwd: effectiveCwd, model: options?.model ?? null },
          execute: async () => {
            const harness = this.requireHarness();
            const conv = await harness.createConversation(
              {
                ownership: { kind: "ownerless" },
                agent: {
                  model: this.defaultModel,
                  cwd: effectiveCwd,
                },
              },
              params.ctx,
            );
            const convId = String(conv.id);
            params.onChildConversation?.(convId);
            return { value: { convId }, childConvId: convId };
          },
        });
        return res.value.convId;
      },

      agentSend: async <T = unknown>(
        convId: string,
        prompt: string,
        options?: WorkflowAgentOptions,
      ) => {
        const stepKey = nextKey("agent_send", options?.stepKey);
        const res = await this.journal.runStep<WorkflowAgentResult<T>>({
          runId: params.runId,
          stepKey,
          kind: "agent_send",
          input: { convId, prompt, role: options?.role ?? "scout" },
          execute: async () => {
            const harness = this.requireHarness();
            const result = await runWorkflowAgent<T>({
              harness,
              ctx: params.ctx,
              piHome: this.piHome,
              repoDir: this.repoDir,
              ...(this.agentsHome !== undefined ? { agentsHome: this.agentsHome } : {}),
              defaultCwd: options?.cwd ?? params.cwd,
              defaultModel: this.defaultModel,
              workflowResultTool: this.workflowResultTool,
              sharedState: this.sharedState,
              prompt,
              existingConvId: toConvId(convId),
              ...(options !== undefined ? { options } : {}),
              onConversationCreated: (cid) => {
                const roleProfile = this.sharedState.conversationRoles.get(cid);
                if (roleProfile && this.roles) {
                  this.roles.setConversationRole(cid, roleProfile);
                }
              },
            });
            return {
              value: result,
              childConvId: result.convId,
              costUsd: result.costUsd,
              tokensUsed: result.tokensUsed,
            };
          },
        });
        assertBudgetAfterStep(stepKey);
        return res.value;
      },

      parallel: async <T = unknown>(
        tasks: readonly ((ctx: WorkflowContext) => Promise<T>)[],
        options?: { readonly stepKey?: string },
      ) => {
        const stepKey = nextKey("parallel", options?.stepKey);
        const res = await this.journal.runStep<T[]>({
          runId: params.runId,
          stepKey,
          kind: "parallel",
          input: { count: tasks.length, stepKey },
          execute: async () => {
            const childOutputs = await Promise.all(
              tasks.map(async (taskFn, idx) => {
                const childCtx = this.createWorkflowContext({
                  ...params,
                  prefix: `${stepKey}/branch_${idx}`,
                });
                return taskFn(childCtx);
              }),
            );
            return { value: childOutputs };
          },
        });
        assertBudgetAfterStep(stepKey);
        return res.value;
      },

      pipeline: async (stages, initialInput, options) => {
        const stepKey = nextKey("pipeline", options?.stepKey);
        const res = await this.journal.runStep<unknown>({
          runId: params.runId,
          stepKey,
          kind: "pipeline",
          input: {
            stages: stages.map((s) => ({
              id: s.id ?? null,
              name: s.name ?? null,
              slug: s.slug ?? null,
              role: s.role ?? null,
              prompt: s.prompt ?? null,
              command: s.command ?? null,
            })),
            initialInput: initialInput ?? null,
          },
          execute: async () => {
            let currentInput: unknown = initialInput;
            const stageResults: unknown[] = [];

            for (let i = 0; i < stages.length; i += 1) {
              const stage = stages[i]!;
              const stagePrefix = `${stepKey}/stage_${i + 1}`;
              const stageCtx = this.createWorkflowContext({
                ...params,
                prefix: stagePrefix,
              });

              if (stage.run) {
                currentInput = await stage.run(stageCtx, currentInput);
              } else if (stage.command) {
                const sh = await stageCtx.shell(stage.command, {
                  stepKey: "shell",
                });
                currentInput = sh.stdout;
              } else {
                const promptParts: string[] = [];
                if (stage.skillContent) {
                  promptParts.push(
                    `<skill-ref slug="${stage.slug ?? stage.name ?? `stage-${i + 1}`}">\n${stage.skillContent}\n</skill-ref>`,
                  );
                } else if (stage.slug) {
                  promptParts.push(`/skill:${stage.slug}`);
                }
                if (stage.prompt) {
                  promptParts.push(stage.prompt);
                }
                if (currentInput !== undefined && currentInput !== null) {
                  const serialized =
                    typeof currentInput === "string"
                      ? currentInput
                      : JSON.stringify(currentInput);
                  if (serialized.length > 0) {
                    promptParts.push(`Previous stage output:\n${serialized}`);
                  }
                }
                const promptText = promptParts.join("\n\n") || `Execute stage ${i + 1}`;
                const agentRes = await stageCtx.agent(promptText, {
                  role: stage.role ?? "developer",
                  stepKey: "agent",
                });
                currentInput = agentRes.output;
              }
              stageResults.push(currentInput);
            }

            return {
              value: {
                finalOutput: currentInput,
                stages: stageResults,
              },
            };
          },
        });
        assertBudgetAfterStep(stepKey);
        return res.value;
      },

      withWorktree: async <T = unknown>(
        wtOptions: WorkflowWorktreeOptions,
        fn: (wtCtx: WorkflowWorktreeContext) => Promise<T>,
      ) => {
        const stepKey = nextKey("worktree", wtOptions.stepKey);
        const res = await this.journal.runStep<T>({
          runId: params.runId,
          stepKey,
          kind: "worktree",
          input: {
            name: wtOptions.name,
            baseRef: wtOptions.baseRef ?? null,
          },
          execute: async () => {
            const wt = await createWorkflowWorktree({
              repoDir: this.repoDir,
              runId: params.runId,
              name: wtOptions.name,
              ...(wtOptions.baseRef !== undefined ? { baseRef: wtOptions.baseRef } : {}),
            });
            const worktreeConvIds: string[] = [];
            try {
              const childBase = this.createWorkflowContext({
                ...params,
                cwd: wt.worktreePath,
                prefix: stepKey,
                onChildConversation: (cid) => {
                  worktreeConvIds.push(cid);
                },
              });
              const wtCtx: WorkflowWorktreeContext = {
                ...childBase,
                worktreePath: wt.worktreePath,
                branch: wt.branch,
                env: wt.env,
              };
              const val = await fn(wtCtx);
              return { value: val };
            } finally {
              if (this.repl) {
                for (const cid of worktreeConvIds) {
                  if (this.repl.hasSupervisor(cid)) {
                    await this.repl.getSupervisor(cid).shutdown().catch(() => undefined);
                  }
                }
              }
              await wt.cleanup();
            }
          },
        });
        assertBudgetAfterStep(stepKey);
        return res.value;
      },

      checkpoint: async (name: string, payload?: Record<string, unknown>) => {
        const stepKey = `checkpoint:${name}`;
        const inputDigest = computeInputDigest({ name, payload: payload ?? {} });
        const existing = this.journal.getStep(params.runId, stepKey);

        if (existing && existing.status === "completed" && existing.outputJson !== null) {
          return JSON.parse(existing.outputJson) as CheckpointDecision;
        }

        const signal = await params.readSignal(stepKey);
        if (signal && signal.kind === "value") {
          const decision = signal.value;
          this.journal.upsertStepState({
            runId: params.runId,
            stepKey,
            kind: "checkpoint",
            status: decision.decision === "reject" ? "failed" : "completed",
            inputDigest,
            output: decision,
          });
          if (decision.decision === "reject") {
            throw new WorkflowCheckpointRejectedError(
              params.runId,
              name,
              decision.reason,
            );
          }
          return decision;
        }

        this.journal.upsertStepState({
          runId: params.runId,
          stepKey,
          kind: "checkpoint",
          status: "parked",
          inputDigest,
          output: payload ?? {},
        });
        throw new PauseForCheckpointControl(stepKey, name, payload);
      },

      shell: async (
        command: string,
        shOptions?: WorkflowShellOptions,
      ): Promise<WorkflowShellResult> => {
        const stepKey = nextKey("shell", shOptions?.stepKey);
        const cwd = shOptions?.cwd ?? params.cwd;
        const res = await this.journal.runStep<WorkflowShellResult>({
          runId: params.runId,
          stepKey,
          kind: "shell",
          input: { command, cwd },
          execute: async () => {
            const guard = guardToolCommand({
              command,
              workspaceDir: cwd,
              piHome: this.piHome,
            });
            if (!guard.allowed) {
              throw new Error(
                guard.reason ?? `Blocked workflow shell command: ${command}`,
              );
            }
            let stdout = "";
            let stderr = "";
            let exitCode = 0;
            try {
              const out = await execFileAsync("/bin/bash", ["-lc", command], {
                cwd,
                timeout: shOptions?.timeoutMs ?? 120_000,
                maxBuffer: 1024 * 1024,
              });
              stdout = out.stdout;
              stderr = out.stderr;
            } catch (err) {
              const e = err as {
                code?: number | string;
                stdout?: string;
                stderr?: string;
                message?: string;
              };
              exitCode = typeof e.code === "number" ? e.code : 1;
              stdout = e.stdout ?? "";
              stderr = e.stderr ?? e.message ?? String(err);
              if (!shOptions?.allowNonZeroExit) {
                throw new Error(
                  `Shell command failed (exitCode=${exitCode}): ${stderr || stdout}`,
                );
              }
            }
            return { value: { exitCode, stdout, stderr, cwd } };
          },
        });
        return res.value;
      },

      getTotals: () => this.journal.recomputeRunTotals(params.runId),
    };

    return wfCtx;
  }

  private buildWfAndSubagentTools(): readonly ToolRegistration[] {
    const wfRunTool = defineTool({
      name: "wf.run",
      description: "Start a durable workflow function asynchronously and return a WorkflowHandle.",
      parameters: obj({
        name: str({ minLength: 1 }),
        inputs: opt(obj({}, { open: true })),
      }),
      callers: ["tools"],
      execute: async (args, api, ctx) => {
        const handle = await this.startWorkflow(
          {
            workflowName: args.name,
            input: args.inputs ?? {},
            parentConvId: String(api.conversationId),
            wakeParent: true,
            toolApi: api,
          },
          ctx,
        );
        return {
          output: [{ type: "text", text: JSON.stringify(handle) }],
          details: handle as unknown as JsonObject,
        };
      },
    });

    const wfStatusTool = defineTool({
      name: "wf.status",
      description: "Inspect status, steps, and usage of a workflow run.",
      parameters: obj({ runId: str({ minLength: 1 }) }),
      callers: ["tools"],
      execute: async (args) => {
        const run = this.journal.getRun(args.runId);
        if (!run) {
          throw new Error(`Unknown workflow run: ${args.runId}`);
        }
        const steps = this.journal.listSteps(args.runId);
        const payload = {
          run_id: run.runId,
          name: run.workflowName,
          status: run.status,
          costUsd: run.costUsd,
          tokensUsed: run.tokensUsed,
          result: run.resultJson !== null ? (JSON.parse(run.resultJson) as JsonValue) : null,
          error: run.errorJson !== null ? (JSON.parse(run.errorJson) as JsonValue) : null,
          steps: steps.map((s) => ({
            stepKey: s.stepKey,
            kind: s.kind,
            status: s.status,
            costUsd: s.costUsd,
            tokensUsed: s.tokensUsed,
          })),
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const wfReviewLoopTool = defineTool({
      name: "wf.review_loop",
      description: "Start the built-in developer->shellGate->reviewer loop workflow asynchronously.",
      parameters: obj({
        target: str({ minLength: 1 }),
        maxRounds: opt(int({ minimum: 1 })),
        criteria: opt(str()),
      }),
      callers: ["tools"],
      execute: async (args, api, ctx) => {
        const handle = await this.startWorkflow(
          {
            workflowName: "review_loop",
            input: {
              task: args.target,
              ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}),
              ...(args.criteria !== undefined ? { criteria: args.criteria } : {}),
            },
            parentConvId: String(api.conversationId),
            wakeParent: true,
            toolApi: api,
          },
          ctx,
        );
        return {
          output: [{ type: "text", text: JSON.stringify(handle) }],
          details: handle as unknown as JsonObject,
        };
      },
    });

    const wfAgentTool = defineTool({
      name: "wf.agent",
      description: "Start a single-agent workflow asynchronously and return a WorkflowHandle.",
      parameters: obj({
        role: str({ minLength: 1 }),
        prompt: str({ minLength: 1 }),
        inputs: opt(obj({}, { open: true })),
      }),
      callers: ["tools"],
      execute: async (args, api, ctx) => {
        const handle = await this.startWorkflow(
          {
            workflowName: "__wf_agent__",
            input: {
              role: args.role,
              prompt: args.prompt,
              ...(args.inputs !== undefined ? { inputs: args.inputs } : {}),
            },
            parentConvId: String(api.conversationId),
            wakeParent: true,
            toolApi: api,
          },
          ctx,
        );
        return {
          output: [{ type: "text", text: JSON.stringify(handle) }],
          details: handle as unknown as JsonObject,
        };
      },
    });

    const wfParallelTool = defineTool({
      name: "wf.parallel",
      description: "Start multiple agent workflows concurrently and return WorkflowHandles.",
      parameters: obj({
        tasks: arr(obj({}, { open: true }), { minItems: 1 }),
      }),
      callers: ["tools"],
      execute: async (args, api, ctx) => {
        const handles: WorkflowHandle[] = [];
        for (const taskSpec of args.tasks as WorkflowParallelTaskSpec[]) {
          const handle = await this.startWorkflow(
            {
              workflowName: taskSpec.name ?? "__wf_agent__",
              input: taskSpec.name
                ? taskSpec.inputs ?? {}
                : {
                    role: taskSpec.role ?? "scout",
                    prompt: taskSpec.prompt ?? "",
                    ...(taskSpec.inputs !== undefined ? { inputs: taskSpec.inputs } : {}),
                  },
              parentConvId: String(api.conversationId),
              wakeParent: true,
              toolApi: api,
            },
            ctx,
          );
          handles.push(handle);
        }
        return {
          output: [{ type: "text", text: JSON.stringify({ handles }) }],
          details: { handles: toJsonValue(handles) },
        };
      },
    });

    const wfPipelineTool = defineTool({
      name: "wf.pipeline",
      description: "Start a staged workflow pipeline asynchronously and return a WorkflowHandle.",
      parameters: obj({
        stages: arr(obj({}, { open: true }), { minItems: 1 }),
        inputs: opt(obj({}, { open: true })),
      }),
      callers: ["tools"],
      execute: async (args, api, ctx) => {
        const handle = await this.startWorkflow(
          {
            workflowName: "__wf_pipeline__",
            input: {
              stages: args.stages,
              ...(args.inputs !== undefined ? { inputs: args.inputs } : {}),
            },
            parentConvId: String(api.conversationId),
            wakeParent: true,
            toolApi: api,
          },
          ctx,
        );
        return {
          output: [{ type: "text", text: JSON.stringify(handle) }],
          details: handle as unknown as JsonObject,
        };
      },
    });

    const wfWithWorktreeTool = defineTool({
      name: "wf.with_worktree",
      description: "Execute a command inside an isolated Git worktree and clean up.",
      parameters: obj({
        branch: str({ minLength: 1 }),
        command: str({ minLength: 1 }),
      }),
      callers: ["tools"],
      execute: async (args) => {
        const runId = `wt_${randomUUID().slice(0, 8)}`;
        const wt = await createWorkflowWorktree({
          repoDir: this.repoDir,
          runId,
          name: args.branch,
        });
        try {
          const guard = guardToolCommand({
            command: args.command,
            workspaceDir: wt.worktreePath,
            piHome: this.piHome,
          });
          if (!guard.allowed) {
            throw new Error(guard.reason ?? `Blocked worktree command: ${args.command}`);
          }
          let stdout = "";
          let stderr = "";
          let exitCode = 0;
          try {
            const res = await execFileAsync("/bin/bash", ["-lc", args.command], {
              cwd: wt.worktreePath,
              timeout: 120_000,
            });
            stdout = res.stdout;
            stderr = res.stderr;
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
            exitCode = typeof e.code === "number" ? e.code : 1;
            stdout = e.stdout ?? "";
            stderr = e.stderr ?? e.message ?? String(err);
          }
          const result = {
            branch: wt.branch,
            worktreePath: wt.worktreePath,
            exitCode,
            stdout,
            stderr,
          };
          return {
            output: [{ type: "text", text: JSON.stringify(result) }],
            details: result,
          };
        } finally {
          await wt.cleanup();
        }
      },
    });

    const wfCheckpointTool = defineTool({
      name: "wf.checkpoint",
      description: "Inspect or record a workflow checkpoint.",
      parameters: obj({
        runId: str({ minLength: 1 }),
        name: opt(str()),
        label: opt(str()),
        payload: opt(obj({}, { open: true })),
      }),
      callers: ["tools"],
      execute: async (args) => {
        const cpName = args.name ?? args.label ?? "checkpoint";
        const stepKey = `checkpoint:${cpName}`;
        const existing = this.journal.getStep(args.runId, stepKey);
        if (existing) {
          const details: JsonObject = {
            run_id: args.runId,
            name: cpName,
            status: existing.status,
            output: existing.outputJson !== null ? (JSON.parse(existing.outputJson) as JsonValue) : null,
          };
          return {
            output: [{ type: "text", text: JSON.stringify(details) }],
            details,
          };
        }
        const details: JsonObject = {
          run_id: args.runId,
          name: cpName,
          status: "pending",
          output: toJsonValue(args.payload ?? {}),
        };
        return {
          output: [{ type: "text", text: JSON.stringify(details) }],
          details,
        };
      },
    });

    const launchSubagent = async (
      entry: InternalSubagentEntry,
      prompt: string,
      ctx: Context,
    ): Promise<void> => {
      const harness = this.requireHarness();
      let cwd = this.repoDir;
      if (entry.record.workspace === "branch") {
        const wt = await createWorkflowWorktree({
          repoDir: this.repoDir,
          runId: entry.record.agentId,
          name: entry.record.role,
        });
        cwd = wt.worktreePath;
        entry.worktreeCleanup = wt.cleanup;
        entry.record = {
          ...entry.record,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          updatedAt: Date.now(),
        };
        this.persistSubagent(entry.record);
      }

      let resolveCreated!: () => void;
      let rejectCreated!: (err: unknown) => void;
      const convCreated = new Promise<void>((res, rej) => {
        resolveCreated = res;
        rejectCreated = rej;
      });
      let createdSettled = false;

      const requestedModel = entry.record.model;

      entry.promise = (async () => {
        try {
          const res = await runWorkflowAgent({
            harness,
            ctx,
            piHome: this.piHome,
            repoDir: this.repoDir,
            ...(this.agentsHome !== undefined ? { agentsHome: this.agentsHome } : {}),
            defaultCwd: cwd,
            defaultModel: this.defaultModel,
            workflowResultTool: this.workflowResultTool,
            sharedState: this.sharedState,
            prompt,
            options: {
              role: entry.record.role,
              cwd,
              ...(requestedModel !== undefined ? { model: requestedModel } : {}),
              ...(entry.record.thinkingLevel !== undefined
                ? { thinkingLevel: entry.record.thinkingLevel }
                : {}),
              ...(entry.record.maxTurns !== undefined
                ? { maxTurns: entry.record.maxTurns }
                : {}),
              ...(entry.record.maxCostUsd !== undefined
                ? { maxCostUsd: entry.record.maxCostUsd }
                : {}),
              ...(entry.record.timeoutMs !== undefined
                ? { timeoutMs: entry.record.timeoutMs }
                : {}),
              ...(entry.schema !== undefined ? { schema: entry.schema } : {}),
              ...(entry.parentCeiling !== undefined
                ? { parentCeiling: entry.parentCeiling }
                : {}),
            },
            ...(entry.record.convId !== undefined
              ? { existingConvId: toConvId(entry.record.convId) }
              : {}),
            onConversationCreated: (convId) => {
              const roleProfile = this.sharedState.conversationRoles.get(convId);
              const resolvedModel =
                requestedModel ??
                roleProfile?.model ??
                `${this.defaultModel.provider}/${this.defaultModel.modelId}`;
              entry.record = {
                ...entry.record,
                convId,
                model: resolvedModel,
                updatedAt: Date.now(),
              };
              this.persistSubagent(entry.record);
              if (roleProfile && this.roles) {
                this.roles.setConversationRole(convId, roleProfile);
              }
              if (!createdSettled) {
                createdSettled = true;
                resolveCreated();
              }
            },
            onReplConfigure: async (convId, roleProfile: ResolvedRoleProfile) => {
              if (this.repl) {
                await this.repl.getSupervisor(convId, cwd).configure({
                  allowedNamespaces: roleProfile.allowedNamespaces,
                  allowedTools: roleProfile.allowedReplTools,
                  readOnly: roleProfile.workspaceReadOnly,
                });
              }
            },
          });
          if (entry.record.status !== "stopped") {
            entry.record = {
              ...entry.record,
              convId: res.convId,
              status: "completed",
              output: res.text,
              ...(entry.schema !== undefined ? { structuredOutput: res.output } : {}),
              costUsd: (entry.record.costUsd ?? 0) + res.costUsd,
              tokensUsed: (entry.record.tokensUsed ?? 0) + res.tokensUsed,
              updatedAt: Date.now(),
            };
            this.persistSubagent(entry.record);
            await this.injectSubagentResult(entry.record);
            await this.wakeParentForSubagent(entry.record);
          }
        } catch (err) {
          if (!createdSettled) {
            createdSettled = true;
            rejectCreated(err);
          }
          if (entry.record.status !== "stopped") {
            entry.record = {
              ...entry.record,
              status: "failed",
              error: err instanceof Error ? err.message : String(err),
              updatedAt: Date.now(),
            };
            this.persistSubagent(entry.record);
            await this.injectSubagentResult(entry.record);
            await this.wakeParentForSubagent(entry.record);
          }
        }
      })();
      await convCreated;
    };

    const subagentsRunTool = defineTool({
      name: "subagents.run",
      description:
        "Launch a managed subagent asynchronously with optional model, thinking level, budget, timeout, structured schema, and parent wakeups.",
      parameters: obj({
        role: str({ minLength: 1 }),
        prompt: str({ minLength: 1 }),
        workspace: opt(union([lit("inherit"), lit("share"), lit("branch")])),
        model: opt(str({ minLength: 1 })),
        thinkingLevel: opt(
          union([
            lit("off"),
            lit("minimal"),
            lit("low"),
            lit("medium"),
            lit("high"),
            lit("xhigh"),
          ]),
        ),
        maxTurns: opt(int({ minimum: 1 })),
        maxCostUsd: opt(num({ minimum: 0 })),
        timeoutMs: opt(int({ minimum: 1 })),
        schema: opt(obj({}, { open: true })),
        wakeParent: opt(bool()),
      }),
      callers: ["tools"],
      execute: async (args, api, ctx) => {
        const parentConvId =
          api?.conversationId !== undefined ? String(api.conversationId) : undefined;
        const depth = this.getSubagentDepth(parentConvId);
        if (depth > this.maxSubagentDepth) {
          throw new Error(
            `Subagent nesting depth ${depth} exceeds maxSubagentDepth (${this.maxSubagentDepth})`,
          );
        }
        const activeCount = this.countActiveSubagents();
        if (activeCount >= this.maxConcurrentAgents) {
          throw new Error(
            `Active subagent limit reached (${activeCount}/${this.maxConcurrentAgents}); wait for or stop an existing subagent before launching another`,
          );
        }

        const parentCeiling = await this.resolveParentCeiling(parentConvId);

        this.subagentSeq += 1;
        const agentId = `sub_${this.subagentSeq}`;
        const now = Date.now();
        const entry: InternalSubagentEntry = {
          record: {
            agentId,
            ...(parentConvId !== undefined ? { parentConvId } : {}),
            role: args.role,
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(args.thinkingLevel !== undefined
              ? { thinkingLevel: args.thinkingLevel as AgentThinkingLevel }
              : {}),
            prompt: args.prompt,
            workspace: args.workspace ?? "inherit",
            depth,
            status: "running",
            costUsd: 0,
            tokensUsed: 0,
            ...(args.maxTurns !== undefined ? { maxTurns: args.maxTurns } : {}),
            ...(args.maxCostUsd !== undefined ? { maxCostUsd: args.maxCostUsd } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
            ...(args.wakeParent !== undefined ? { wakeParent: args.wakeParent } : {}),
            createdAt: now,
            updatedAt: now,
          },
          ...(args.schema !== undefined ? { schema: args.schema as unknown as Schema } : {}),
          ...(parentCeiling !== undefined ? { parentCeiling } : {}),
        };
        this.subagents.set(agentId, entry);
        this.persistSubagent(entry.record);
        await launchSubagent(entry, args.prompt, ctx);
        const payload = toJsonValue(entry.record) as JsonObject;
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsListTool = defineTool({
      name: "subagents.list",
      description: "List managed subagents and their statuses.",
      parameters: obj({}),
      callers: ["tools"],
      execute: async () => {
        const items = [...this.subagents.values()].map((e) => e.record);
        return {
          output: [{ type: "text", text: JSON.stringify(items) }],
          details: { subagents: toJsonValue(items) },
        };
      },
    });

    const subagentsInspectTool = defineTool({
      name: "subagents.inspect",
      description: "Inspect a managed subagent by agentId.",
      parameters: obj({ agentId: str({ minLength: 1 }) }),
      callers: ["tools"],
      execute: async (args) => {
        const entry = this.subagents.get(args.agentId);
        if (!entry) {
          throw new Error(`Unknown subagent: ${args.agentId}`);
        }
        const payload = toJsonValue(entry.record) as JsonObject;
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsWaitTool = defineTool({
      name: "subagents.wait",
      description:
        "Wait for one or more subagents to finish (mode: 'all' or 'any') with an optional timeout.",
      parameters: obj({
        agentIds: arr(str({ minLength: 1 })),
        mode: opt(union([lit("all"), lit("any")])),
        timeoutMs: opt(int({ minimum: 1 })),
      }),
      callers: ["tools"],
      execute: async (args) => {
        const result = await this.waitForSubagents(args.agentIds, {
          mode: args.mode ?? "all",
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        });
        const payload = toJsonValue(result) as JsonObject;
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsDiffTool = defineTool({
      name: "subagents.diff",
      description:
        "Inspect git status and diff for a branch-isolated subagent worktree.",
      parameters: obj({ agentId: str({ minLength: 1 }) }),
      callers: ["tools"],
      execute: async (args) => {
        const diffResult = await this.getSubagentDiff(args.agentId);
        const payload = toJsonValue(diffResult) as JsonObject;
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsCleanupTool = defineTool({
      name: "subagents.cleanup",
      description:
        "Remove a subagent's isolated git worktree and temporary branch.",
      parameters: obj({ agentId: str({ minLength: 1 }) }),
      callers: ["tools"],
      execute: async (args) => {
        const cleanupResult = await this.cleanupSubagent(args.agentId);
        const payload = toJsonValue(cleanupResult) as JsonObject;
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsSteerTool = defineTool({
      name: "subagents.steer",
      description: "Send a steering message to an active or idle subagent.",
      parameters: obj({
        agentId: str({ minLength: 1 }),
        message: str({ minLength: 1 }),
      }),
      callers: ["tools"],
      execute: async (args, _api, ctx) => {
        const entry = this.subagents.get(args.agentId);
        if (!entry || !entry.record.convId) {
          throw new Error(`Subagent not active: ${args.agentId}`);
        }
        const harness = this.requireHarness();
        const convId = toConvId(entry.record.convId);
        const conv = await harness.conversation(convId, ctx);
        if (!conv) {
          throw new Error(`Subagent conversation not found: ${entry.record.convId}`);
        }
        const previousStatus = entry.record.status;
        const prevUsage = await harness.snapshot(UsageDoc, convId, ctx);
        const prevTotals = extractUsageTotals(prevUsage);

        await conv.submit(
          {
            type: "input",
            content: [{ type: "text", text: args.message }],
            whenBusy: "steer",
          },
          ctx,
        );
        entry.record = {
          ...entry.record,
          status: "running",
          updatedAt: Date.now(),
        };
        this.persistSubagent(entry.record);
        if (previousStatus !== "running") {
          entry.promise = (async () => {
            try {
              await conv.waitForIdle(BACKGROUND_CONTEXT);
              const view = await conv.context(BACKGROUND_CONTEXT);
              let latestText = "";
              for (let i = view.messages.length - 1; i >= 0; i -= 1) {
                const m = view.messages[i] as { role?: unknown; content?: unknown } | undefined;
                if (m?.role === "assistant") {
                  if (typeof m.content === "string") {
                    latestText = m.content;
                  } else if (Array.isArray(m.content)) {
                    latestText = m.content
                      .filter(
                        (b): b is { type: string; text: string } =>
                          typeof b === "object" &&
                          b !== null &&
                          (b as { type?: unknown }).type === "text" &&
                          typeof (b as { text?: unknown }).text === "string",
                      )
                      .map((b) => b.text)
                      .join("\n");
                  }
                  break;
                }
              }
              const nextUsage = await harness.snapshot(
                UsageDoc,
                convId,
                BACKGROUND_CONTEXT,
              );
              const nextTotals = extractUsageTotals(nextUsage);
              const deltaCost = Math.max(0, nextTotals.costUsd - prevTotals.costUsd);
              const deltaTokens = Math.max(
                0,
                nextTotals.tokensUsed - prevTotals.tokensUsed,
              );
              if (entry.record.status !== "stopped") {
                entry.record = {
                  ...entry.record,
                  status: "completed",
                  output: latestText,
                  costUsd: (entry.record.costUsd ?? 0) + deltaCost,
                  tokensUsed: (entry.record.tokensUsed ?? 0) + deltaTokens,
                  updatedAt: Date.now(),
                };
                this.persistSubagent(entry.record);
                await this.injectSubagentResult(entry.record);
                await this.wakeParentForSubagent(entry.record);
              }
            } catch (err) {
              if (entry.record.status !== "stopped") {
                entry.record = {
                  ...entry.record,
                  status: "failed",
                  error: err instanceof Error ? err.message : String(err),
                  updatedAt: Date.now(),
                };
                this.persistSubagent(entry.record);
                await this.injectSubagentResult(entry.record);
                await this.wakeParentForSubagent(entry.record);
              }
            }
          })();
        }
        const payload = {
          agentId: args.agentId,
          steered: true,
          status: entry.record.status,
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsStopTool = defineTool({
      name: "subagents.stop",
      description: "Abort a running subagent.",
      parameters: obj({ agentId: str({ minLength: 1 }) }),
      callers: ["tools"],
      execute: async (args, _api, ctx) => {
        const entry = this.subagents.get(args.agentId);
        if (!entry) {
          throw new Error(`Unknown subagent: ${args.agentId}`);
        }
        entry.record = {
          ...entry.record,
          status: "stopped",
          updatedAt: Date.now(),
        };
        this.persistSubagent(entry.record);
        if (entry.record.convId && this.harness) {
          const conv = await this.harness.conversation(
            toConvId(entry.record.convId),
            ctx,
          );
          if (conv) {
            await conv.abort(ctx);
          }
        }
        if (entry.worktreeCleanup) {
          await entry.worktreeCleanup().catch(() => undefined);
          delete entry.worktreeCleanup;
        }
        const payload = {
          agentId: args.agentId,
          stopped: true,
          status: "stopped",
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    const subagentsRetryTool = defineTool({
      name: "subagents.retry",
      description: "Retry a subagent in a fresh conversation with its original role and prompt.",
      parameters: obj({ agentId: str({ minLength: 1 }) }),
      callers: ["tools"],
      execute: async (args, _api, ctx) => {
        const entry = this.subagents.get(args.agentId);
        if (!entry) {
          throw new Error(`Unknown subagent: ${args.agentId}`);
        }
        if (entry.record.status !== "running") {
          const activeCount = this.countActiveSubagents();
          if (activeCount >= this.maxConcurrentAgents) {
            throw new Error(
              `Active subagent limit reached (${activeCount}/${this.maxConcurrentAgents}); cannot retry ${args.agentId}`,
            );
          }
        }
        if (entry.worktreeCleanup) {
          await entry.worktreeCleanup().catch(() => undefined);
          delete entry.worktreeCleanup;
        }
        const {
          convId: _oldConvId,
          output: _oldOutput,
          structuredOutput: _oldStructured,
          error: _oldError,
          worktreePath: _oldWt,
          branch: _oldBranch,
          ...baseRecord
        } = entry.record;
        entry.record = {
          ...baseRecord,
          status: "running",
          updatedAt: Date.now(),
        };
        this.persistSubagent(entry.record);
        await launchSubagent(entry, entry.record.prompt, ctx);
        const payload = {
          agentId: args.agentId,
          retried: true,
          status: entry.record.status,
          ...(entry.record.convId !== undefined ? { convId: entry.record.convId } : {}),
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    });

    return [
      wfRunTool,
      wfStatusTool,
      wfReviewLoopTool,
      wfAgentTool,
      wfParallelTool,
      wfPipelineTool,
      wfWithWorktreeTool,
      wfCheckpointTool,
      subagentsRunTool,
      subagentsListTool,
      subagentsInspectTool,
      subagentsWaitTool,
      subagentsDiffTool,
      subagentsCleanupTool,
      subagentsSteerTool,
      subagentsStopTool,
      subagentsRetryTool,
    ];
  }

  /** Wait for a single async subagent to finish (useful in tests and callers). */
  async waitForSubagent(agentId: string): Promise<SubagentRecord> {
    const entry = this.subagents.get(agentId);
    if (!entry) {
      throw new Error(`Unknown subagent: ${agentId}`);
    }
    if (entry.promise) {
      await entry.promise;
    }
    return entry.record;
  }

  /** Wait for multiple subagents (`mode: "all" | "any"`) with an optional timeout. */
  async waitForSubagents(
    agentIds: readonly string[],
    options: { readonly mode?: "all" | "any"; readonly timeoutMs?: number } = {},
  ): Promise<SubagentWaitResult> {
    const mode = options.mode ?? "all";
    const uniqueIds = [...new Set(agentIds)];
    for (const id of uniqueIds) {
      if (!this.subagents.has(id)) {
        throw new Error(`Unknown subagent: ${id}`);
      }
    }

    const buildSnapshot = (timedOut: boolean): SubagentWaitResult => {
      const completed: string[] = [];
      const pending: string[] = [];
      const results: Record<string, SubagentRecord> = {};
      for (const id of uniqueIds) {
        const rec = this.subagents.get(id)!.record;
        results[id] = rec;
        if (rec.status === "running") {
          pending.push(id);
        } else {
          completed.push(id);
        }
      }
      return { mode, timedOut, completed, pending, results };
    };

    if (uniqueIds.length === 0) {
      return buildSnapshot(false);
    }

    const alreadyDone = uniqueIds.filter(
      (id) => this.subagents.get(id)!.record.status !== "running",
    );
    if (
      (mode === "any" && alreadyDone.length > 0) ||
      (mode === "all" && alreadyDone.length === uniqueIds.length)
    ) {
      return buildSnapshot(false);
    }

    const pendingPromises = uniqueIds
      .map((id) => this.subagents.get(id)!)
      .filter((e) => e.record.status === "running" && e.promise !== undefined)
      .map((e) => e.promise!);

    if (pendingPromises.length === 0) {
      return buildSnapshot(false);
    }

    const waitPromise =
      mode === "any"
        ? Promise.race(pendingPromises).then(() => false)
        : Promise.all(pendingPromises).then(() => false);

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timedOut = await Promise.race([
          waitPromise,
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), options.timeoutMs);
          }),
        ]);
        return buildSnapshot(timedOut);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }

    await waitPromise;
    return buildSnapshot(false);
  }

  /** Inspect git status and diff for a branch-isolated subagent worktree. */
  async getSubagentDiff(agentId: string): Promise<SubagentDiffResult> {
    const entry = this.subagents.get(agentId);
    if (!entry) {
      throw new Error(`Unknown subagent: ${agentId}`);
    }
    const { workspace, worktreePath, branch } = entry.record;
    if (!worktreePath) {
      return {
        agentId,
        workspace,
        ...(branch !== undefined ? { branch } : {}),
        status: "",
        diff: "",
        changedFiles: [],
      };
    }

    const statusRes = await execFileAsync(
      "git",
      ["status", "--short"],
      { cwd: worktreePath },
    ).catch(() => ({ stdout: "", stderr: "" }));
    const diffRes = await execFileAsync(
      "git",
      ["diff", "HEAD"],
      { cwd: worktreePath, maxBuffer: 4 * 1024 * 1024 },
    ).catch(() => ({ stdout: "", stderr: "" }));

    const statusText = statusRes.stdout.trim();
    const changedFiles = statusText
      ? statusText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => line.replace(/^[^\s]+\s+/, ""))
      : [];

    return {
      agentId,
      workspace,
      worktreePath,
      ...(branch !== undefined ? { branch } : {}),
      status: statusText,
      diff: diffRes.stdout,
      changedFiles,
    };
  }

  /** Remove a subagent's isolated git worktree and branch (works even after restart). */
  async cleanupSubagent(agentId: string): Promise<{
    readonly agentId: string;
    readonly cleaned: boolean;
    readonly worktreePath?: string;
    readonly branch?: string;
  }> {
    const entry = this.subagents.get(agentId);
    if (!entry) {
      throw new Error(`Unknown subagent: ${agentId}`);
    }
    const { worktreePath, branch } = entry.record;
    if (entry.worktreeCleanup) {
      await entry.worktreeCleanup().catch(() => undefined);
      delete entry.worktreeCleanup;
    } else if (worktreePath) {
      await execFileAsync(
        "git",
        ["worktree", "remove", "--force", worktreePath],
        { cwd: this.repoDir },
      ).catch(() => undefined);
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await execFileAsync("git", ["worktree", "prune"], {
        cwd: this.repoDir,
      }).catch(() => undefined);
      if (branch) {
        await execFileAsync("git", ["branch", "-D", branch], {
          cwd: this.repoDir,
        }).catch(() => undefined);
      }
    }

    const { worktreePath: _wt, branch: _br, ...rest } = entry.record;
    entry.record = {
      ...rest,
      updatedAt: Date.now(),
    };
    this.persistSubagent(entry.record);

    return {
      agentId,
      cleaned: Boolean(worktreePath || branch),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(branch !== undefined ? { branch } : {}),
    };
  }
}

export function createWorkflowsEngine(
  options: WorkflowsEngineOptions,
): WorkflowsEngine {
  return new WorkflowsEngine(options);
}
