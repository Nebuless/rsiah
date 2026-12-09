import {
  type Context,
  type ConversationId,
  defineExtension,
  defineTask,
  type Extension,
  GenerationTask,
  type Harness,
  hook,
  hookTask,
  type JsonValue,
  type RsiFrictionEvent,
  RsiFrictionDoc,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@harsi/core";
import { detectInlineCorrection } from "@harsi/memory";
import type { WorkflowsEngine } from "@harsi/workflows";
import { CanaryMonitor, type CanaryTurnObservation } from "./canary.js";
import {
  createFastLoopArtifacts,
  type FastLoopArtifacts,
} from "./fast-loop.js";
import {
  registerRsiOptimizeWorkflow,
  type RsiOptimizeInput,
} from "./rsi-optimize.js";
import { createMeasuredRsiWorkflow, type MeasuredRsiOptions } from "./measured-workflow.js";
import { SimStore } from "./sim-store.js";

export type RecordFrictionTaskInput = {
  [key: string]: JsonValue;
  conversationId: number;
  events: RsiFrictionEvent[];
  canaryTurn: {
    [key: string]: JsonValue;
    sessionId: string;
    replErrorCount: number;
    replCallCount: number;
    timestamp: number;
  };
};

export type RecordFrictionTaskState = {
  readonly phase: "run";
};

export type RecordFrictionTaskResult = {
  readonly recorded: number;
  readonly totalEvents: number;
  readonly canaryStatus: string;
};

export interface ContinualRsiExtensionOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly role?: string;
  readonly configuredGatePaths?: readonly string[];
  readonly maxOverlayChars?: number;
  readonly simStore?: SimStore;
  readonly canary?: CanaryMonitor;
  readonly proposeOverlay?: (observation: string) => Promise<string> | string;
  readonly onFrictionThreshold?: (params: {
    readonly conversationId: number;
    readonly events: readonly RsiFrictionEvent[];
  }) => Promise<void> | void;
  readonly frictionThreshold?: number;
}

export interface ContinualRsiBundle {
  readonly extension: Extension;
  readonly simStore: SimStore;
  readonly canary: CanaryMonitor;
  readonly fastLoop: FastLoopArtifacts;
  readonly namespaceHandlers: Readonly<
    Record<
      string,
      (
        args: Record<string, unknown>,
        api: ToolExecutionApi,
        context: Context,
      ) => Promise<unknown>
    >
  >;
  readonly tools: readonly ToolRegistration[];
  readonly registerWorkflows: (
    engine: WorkflowsEngine,
    defaults?: Partial<RsiOptimizeInput>,
    measured?: MeasuredRsiOptions,
  ) => void;
  readonly recordUserTurnCorrection: (
    harness: Harness,
    convId: ConversationId,
    userText: string,
    context: Context,
    sessionId?: string,
  ) => Promise<boolean>;
}

/**
 * Create the Phase 5 Dual-Speed RSI extension wiring:
 * - Fast loop (`RefinePlanTask`, `refine.*`, `harness.*`, `RsiSessionHarnessDoc`, `RsiFastLoopDoc`)
 * - Friction tracking (`RsiFrictionDoc` + `detectInlineCorrection`)
 * - Deep loop (`rsiOptimize` workflow registration)
 * - Scoped cross-session `CanaryMonitor`
 */
export function createContinualRsiExtension(
  options: ContinualRsiExtensionOptions,
): ContinualRsiBundle {
  const simStore = options.simStore ?? new SimStore(options.piHome);
  const canary =
    options.canary ??
    new CanaryMonitor({
      piHome: options.piHome,
      simStore,
    });

  const fastLoop = createFastLoopArtifacts({
    piHome: options.piHome,
    workspaceDir: options.workspaceDir,
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.configuredGatePaths !== undefined
      ? { configuredGatePaths: options.configuredGatePaths }
      : {}),
    ...(options.maxOverlayChars !== undefined
      ? { maxOverlayChars: options.maxOverlayChars }
      : {}),
    ...(options.proposeOverlay !== undefined
      ? { proposeOverlay: options.proposeOverlay }
      : {}),
  });

  const frictionThreshold = options.frictionThreshold ?? 3;

  const recordFrictionTask = defineTask<
    RecordFrictionTaskInput,
    RecordFrictionTaskState,
    RecordFrictionTaskResult,
    Record<string, never>
  >({
    name: "harsi.rsi.record_friction",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const convId =
          task.conversationId ?? (task.input.conversationId as ConversationId);
        let canaryStatus = "ok";
        const evalRes = await canary.recordTurn(task.input.canaryTurn);
        canaryStatus = evalRes.status;

        let countValue = 0;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(RsiFrictionDoc, convId);
          if (task.input.events.length > 0) {
            doc.events = [...doc.events, ...task.input.events];
          }
          const count = doc.events.length;
          countValue = count;
          return {
            status: "terminal" as const,
            outcome: {
              status: "completed" as const,
              result: {
                recorded: task.input.events.length,
                totalEvents: count,
                canaryStatus,
              },
            },
          };
        }, context);

        if (
          options.onFrictionThreshold &&
          task.input.events.length > 0 &&
          countValue >= frictionThreshold
        ) {
          await options.onFrictionThreshold({
            conversationId: Number(convId),
            events: task.input.events,
          });
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        async () => ({
          status: "terminal" as const,
          outcome: { status: "aborted" as const },
        }),
        context,
      );
    },
  });

  const frictionAndCanaryHook = hook(GenerationTask, {
    afterTools: async (_assistant, results, api, context) => {
      let replCallCount = 0;
      let replErrorCount = 0;
      const newEvents: RsiFrictionEvent[] = [];

      for (const entryId of results) {
        const entry = await api.entry(entryId, context);
        const msg = entry?.model?.[0];
        if (!msg || msg.role !== "toolResult") {
          continue;
        }
        replCallCount += 1;
        if (msg.isError) {
          replErrorCount += 1;
          const summaryText = msg.content
            .filter((part): part is { type: "text"; text: string } => part.type === "text")
            .map((part) => part.text)
            .join(" ")
            .slice(0, 240);
          newEvents.push({
            id: `fric_${String(entryId)}`,
            kind: "tool_error",
            summary: summaryText || `Tool ${msg.toolName} returned an error`,
            namespace: msg.toolName,
            entryId: String(entryId),
            timestamp: api.now(),
          });
        }
      }

      if (newEvents.length === 0 && replCallCount === 0) {
        return { tasks: [] };
      }

      return {
        tasks: [
          hookTask(recordFrictionTask, {
            conversationId: Number(api.conversationId),
            events: newEvents,
            canaryTurn: {
              sessionId: String(api.conversationId),
              replCallCount,
              replErrorCount,
              timestamp: api.now(),
            },
          }),
        ],
      };
    },
  });

  const extension = defineExtension({
    name: "harsi-rsi",
    tasks: [fastLoop.refinePlanTask, fastLoop.boundaryOverlayTask, recordFrictionTask],
    tools: [...fastLoop.tools],
    hooks: [fastLoop.generationHook, frictionAndCanaryHook],
  });

  const recordUserTurnCorrection = async (
    harness: Harness,
    convId: ConversationId,
    userText: string,
    context: Context,
    sessionId?: string,
  ): Promise<boolean> => {
    const detection = detectInlineCorrection(userText);
    if (!detection.detected) {
      return false;
    }

    const conv = await harness.conversation(convId, context);
    if (conv) {
      const now = Date.now();
      await conv.commit(async (tx) => {
        const doc = await tx.doc(RsiFrictionDoc, convId);
        doc.events = [
          ...doc.events,
          {
            id: `corr_${now}`,
            kind: "user_correction",
            summary: (detection.normalizedRule ?? userText).slice(0, 240),
            timestamp: now,
          },
        ];
        return undefined;
      }, context);
    }

    await canary.recordTurn({
      sessionId: sessionId ?? String(convId),
      replCallCount: 1,
      replErrorCount: 0,
      targetedCorrection: true,
      timestamp: Date.now(),
    });
    return true;
  };

  return {
    extension,
    simStore,
    canary,
    fastLoop,
    namespaceHandlers: fastLoop.namespaceHandlers,
    tools: fastLoop.tools,
    registerWorkflows: (engine, defaults, measured) => {
      const config = {
        piHome: options.piHome,
        workspaceDir: options.workspaceDir,
        simStore,
        canary,
        ...defaults,
      };
      if (measured) {
        if (defaults?.baseline || defaults?.evaluator || defaults?.regressionSuite || defaults?.beforePromotion) {
          throw new Error("Configure measured trials instead of overriding the measured workflow's evidence hooks");
        }
        const workflow = createMeasuredRsiWorkflow(config, measured);
        for (const name of [workflow.name, "rsiOptimize", "rsi_optimize"]) {
          engine.defineWorkflowFunction({ ...workflow, name });
        }
      } else registerRsiOptimizeWorkflow(engine, config);
    },
    recordUserTurnCorrection,
  };
}
