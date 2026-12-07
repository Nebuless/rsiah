import type { UsageState } from "@harsi/core";
import {
  WorkflowBudgetExceededError,
  type WorkflowBudgetConfig,
  type WorkflowBudgetWarning,
  type WorkflowUsageTotals,
} from "./types.js";

/**
 * Sum model cost (USD) and token counts from a Pi Durable `docs["pi.usage"]` snapshot.
 */
export function extractUsageTotals(usage: UsageState | undefined): WorkflowUsageTotals {
  if (!usage) {
    return { costUsd: 0, tokensUsed: 0 };
  }
  let costUsd = 0;
  let tokensUsed = 0;

  for (const modelUsage of Object.values(usage.models ?? {})) {
    costUsd += Number(modelUsage.cost?.total ?? 0);
    const modelTokens =
      modelUsage.totalTokens > 0
        ? modelUsage.totalTokens
        : Number(modelUsage.input ?? 0) +
          Number(modelUsage.output ?? 0) +
          Number(modelUsage.cacheRead ?? 0) +
          Number(modelUsage.cacheWrite ?? 0);
    tokensUsed += Number(modelTokens);
  }

  return { costUsd, tokensUsed };
}

/**
 * Enforce soft warning thresholds and hard termination thresholds on cumulative
 * workflow cost (USD) and tokens.
 */
export function checkWorkflowBudgets(params: {
  readonly runId: string;
  readonly stepKey: string;
  readonly totals: WorkflowUsageTotals;
  readonly budget?: WorkflowBudgetConfig;
  readonly emittedSoftKeys: Set<string>;
  readonly warnings: WorkflowBudgetWarning[];
  readonly onWarning?: (warning: WorkflowBudgetWarning) => void;
}): void {
  const { budget, totals, runId, stepKey } = params;
  if (!budget) {
    return;
  }

  if (budget.hardUsd !== undefined && totals.costUsd > budget.hardUsd) {
    throw new WorkflowBudgetExceededError(
      runId,
      "cost_usd",
      budget.hardUsd,
      totals.costUsd,
    );
  }

  if (budget.hardTokens !== undefined && totals.tokensUsed > budget.hardTokens) {
    throw new WorkflowBudgetExceededError(
      runId,
      "tokens",
      budget.hardTokens,
      totals.tokensUsed,
    );
  }

  if (
    budget.softUsd !== undefined &&
    totals.costUsd >= budget.softUsd &&
    !params.emittedSoftKeys.has("cost_usd")
  ) {
    params.emittedSoftKeys.add("cost_usd");
    const warning: WorkflowBudgetWarning = {
      runId,
      kind: "cost_usd",
      limit: budget.softUsd,
      actual: totals.costUsd,
      stepKey,
    };
    params.warnings.push(warning);
    params.onWarning?.(warning);
  }

  if (
    budget.softTokens !== undefined &&
    totals.tokensUsed >= budget.softTokens &&
    !params.emittedSoftKeys.has("tokens")
  ) {
    params.emittedSoftKeys.add("tokens");
    const warning: WorkflowBudgetWarning = {
      runId,
      kind: "tokens",
      limit: budget.softTokens,
      actual: totals.tokensUsed,
      stepKey,
    };
    params.warnings.push(warning);
    params.onWarning?.(warning);
  }
}
