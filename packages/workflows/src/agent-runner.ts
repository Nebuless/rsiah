import {
  compile,
  type Context,
  type ConversationId,
  type Harness,
  type JsonObject,
  type JsonValue,
  type ModelRef,
  type Schema,
  type ToolRegistration,
  UsageDoc,
  type Validator,
} from "@harsi/core";
import {
  expandSkillPrompt,
  resolveRole,
  type ResolvedRoleProfile,
  type RoleParentCeiling,
} from "@harsi/roles";
import { extractUsageTotals } from "./budgets.js";
import {
  type WorkflowAgentOptions,
  type WorkflowAgentResult,
  WorkflowResultValidationError,
} from "./types.js";

export interface ActiveAgentSchemaState {
  readonly validator: Validator<unknown>;
  readonly schema: Schema;
  readonly wrapped: boolean;
  readonly maxRepairTurns: number;
  repairTurns: number;
  invalidAttempts: number;
  capturedResult: unknown;
  lastErrors: string[];
}

export interface AgentRunnerSharedState {
  readonly schemaStates: Map<string, ActiveAgentSchemaState>;
  readonly conversationRoles: Map<string, ResolvedRoleProfile>;
  readonly conversationCwds: Map<string, string>;
}

export function createAgentRunnerSharedState(): AgentRunnerSharedState {
  return {
    schemaStates: new Map(),
    conversationRoles: new Map(),
    conversationCwds: new Map(),
  };
}

export function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = toJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

export function parseModelRef(
  rawModel: string | undefined,
  fallback: ModelRef,
): ModelRef {
  if (!rawModel) {
    return fallback;
  }
  const slash = rawModel.indexOf("/");
  if (slash > 0 && slash < rawModel.length - 1) {
    return {
      provider: rawModel.slice(0, slash),
      modelId: rawModel.slice(slash + 1),
    };
  }
  return fallback;
}

function isObjectLikeSchema(schema: Schema): boolean {
  const rec = schema as Record<string, unknown>;
  return rec.type === "object" || typeof rec.properties === "object";
}

function extractLastAssistantText(messages: readonly { role: string; content: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") {
      continue;
    }
    if (typeof msg.content === "string") {
      return msg.content;
    }
    if (Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const block of msg.content) {
        if (
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          parts.push((block as { text: string }).text);
        }
      }
      if (parts.length > 0) {
        return parts.join("\n");
      }
    }
  }
  return "";
}

export interface RunWorkflowAgentParams {
  readonly harness: Harness;
  readonly ctx: Context;
  readonly piHome: string;
  readonly repoDir: string;
  readonly agentsHome?: string;
  readonly defaultCwd: string;
  readonly defaultModel: ModelRef;
  readonly workflowResultTool: ToolRegistration;
  readonly sharedState: AgentRunnerSharedState;
  readonly prompt: string;
  readonly options?: WorkflowAgentOptions;
  readonly existingConvId?: ConversationId;
  readonly onConversationCreated?: (convId: string) => void;
  readonly onReplConfigure?: (
    convId: string,
    roleProfile: ResolvedRoleProfile,
  ) => Promise<void>;
  readonly parentCeiling?: RoleParentCeiling;
}

export async function runWorkflowAgent<T = unknown>(
  params: RunWorkflowAgentParams,
): Promise<WorkflowAgentResult<T>> {
  const opts = params.options ?? {};
  const roleName = opts.role ?? "scout";
  const effectiveCwd = opts.cwd ?? params.defaultCwd;
  const parentCeiling = opts.parentCeiling ?? params.parentCeiling;

  const resolvedRoleResult = await resolveRole(roleName, {
    piHome: params.piHome,
    repoDir: params.repoDir,
    ...(parentCeiling !== undefined ? { parentCeiling } : {}),
  });
  const roleProfile = resolvedRoleResult.role;

  const expanded = await expandSkillPrompt(params.prompt, {
    piHome: params.piHome,
    repoDir: params.repoDir,
    ...(params.agentsHome !== undefined ? { agentsHome: params.agentsHome } : {}),
    role: roleProfile,
  });

  const maxRepairTurns = opts.maxRepairTurns ?? 2;
  const schema = opts.schema;
  const wrapped = schema !== undefined ? !isObjectLikeSchema(schema) : false;

  const instructionParts: string[] = [];
  if (roleProfile.body.trim().length > 0) {
    instructionParts.push(roleProfile.body.trim());
  }
  if (schema !== undefined) {
    instructionParts.push(
      `When finished, you MUST call the \`workflow_result\` tool with JSON matching this schema:\n${JSON.stringify(schema)}`,
    );
  }
  const instructions =
    instructionParts.length > 0 ? instructionParts.join("\n\n") : undefined;

  const model = parseModelRef(
    opts.model ?? roleProfile.model,
    params.defaultModel,
  );

  let conv;
  if (params.existingConvId !== undefined) {
    conv = await params.harness.conversation(params.existingConvId, params.ctx);
    if (!conv) {
      throw new Error(`Conversation not found: ${String(params.existingConvId)}`);
    }
  } else {
    conv = await params.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model,
          cwd: effectiveCwd,
          ...(instructions !== undefined ? { instructions } : {}),
          ...(opts.thinkingLevel !== undefined
            ? { thinkingLevel: opts.thinkingLevel }
            : {}),
          ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
          ...(schema !== undefined
            ? { modelTools: { add: [params.workflowResultTool] } }
            : {}),
        },
      },
      params.ctx,
    );
  }

  const convKey = String(conv.id);
  params.sharedState.conversationRoles.set(convKey, roleProfile);
  params.sharedState.conversationCwds.set(convKey, effectiveCwd);
  params.onConversationCreated?.(convKey);

  if (params.onReplConfigure) {
    await params.onReplConfigure(convKey, roleProfile);
  }

  let schemaState: ActiveAgentSchemaState | undefined;
  if (schema !== undefined) {
    schemaState = {
      validator: compile(schema),
      schema,
      wrapped,
      maxRepairTurns,
      repairTurns: 0,
      invalidAttempts: 0,
      capturedResult: undefined,
      lastErrors: [],
    };
    params.sharedState.schemaStates.set(convKey, schemaState);
    if (params.existingConvId !== undefined) {
      await conv.configure(
        {
          modelTools: { add: [params.workflowResultTool] },
          ...(instructions !== undefined ? { instructions } : {}),
        },
        params.ctx,
      );
    }
  } else {
    params.sharedState.schemaStates.delete(convKey);
  }

  const prevUsage = await params.harness.snapshot(UsageDoc, conv.id, params.ctx);
  const prevTotals = extractUsageTotals(prevUsage);

  try {
    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: expanded.expandedPrompt }],
        whenBusy: "followUp",
      },
      params.ctx,
    );
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          conv.waitForIdle(params.ctx),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              void conv.abort(params.ctx).catch(() => undefined);
              reject(new Error(`Agent timed out after ${opts.timeoutMs}ms`));
            }, opts.timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    } else {
      await conv.waitForIdle(params.ctx);
    }

    const view = await conv.context(params.ctx);
    const finalText = extractLastAssistantText(
      view.messages as readonly { role: string; content: unknown }[],
    );

    const nextUsage = await params.harness.snapshot(UsageDoc, conv.id, params.ctx);
    const nextTotals = extractUsageTotals(nextUsage);
    const costUsd = Math.max(0, nextTotals.costUsd - prevTotals.costUsd);
    const tokensUsed = Math.max(0, nextTotals.tokensUsed - prevTotals.tokensUsed);

    if (opts.maxCostUsd !== undefined && costUsd > opts.maxCostUsd) {
      throw new Error(
        `Agent exceeded maxCostUsd budget ($${costUsd.toFixed(4)} > $${opts.maxCostUsd.toFixed(4)})`,
      );
    }

    if (schemaState !== undefined) {
      if (schemaState.capturedResult === undefined) {
        throw new WorkflowResultValidationError(
          convKey,
          `Agent ${convKey} failed to produce a valid workflow_result within ${maxRepairTurns} repair turn(s)`,
          schemaState.lastErrors,
        );
      }
      return {
        output: schemaState.capturedResult as T,
        text: finalText,
        convId: convKey,
        costUsd,
        tokensUsed,
      };
    }

    return {
      output: finalText as T,
      text: finalText,
      convId: convKey,
      costUsd,
      tokensUsed,
    };
  } finally {
    params.sharedState.schemaStates.delete(convKey);
  }
}

export function validateWorkflowResultArgs(
  state: ActiveAgentSchemaState,
  args: JsonObject,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly errors: string[] } {
  const candidate = state.wrapped
    ? (args as { value?: unknown }).value
    : args;
  const errs = state.validator.errors(candidate);
  if (errs.length === 0) {
    return { ok: true, value: candidate };
  }
  const formatted = errs.map((e) => `${e.path || "<root>"}: ${e.message}`);
  return { ok: false, errors: formatted };
}
