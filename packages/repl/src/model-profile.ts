import {
  classifyModelProfile,
  DEFAULT_HARNESS_MANIFEST,
  type HarnessManifest,
  type ModelProfileTier,
} from "@harsi/core";

export type ModelProfile = ModelProfileTier;

export const DEFAULT_SMALL_MAX_CELLS_SOFT_WARNING = 30;
export const DEFAULT_SMALL_AUTO_COMPACT_THRESHOLD_RATIO = 0.75;

export interface ModelProfileConfig {
  readonly profile: ModelProfile;
  readonly stdoutCapChars: number;
  readonly stripFences: boolean;
  readonly autoExecUnawaitedCoroutines: boolean;
  readonly primerTargetTokens: number;
  /** Soft per-turn REPL cell budget (`undefined` = unlimited). */
  readonly maxCellsSoftWarning?: number | undefined;
  /** Context-window ratio triggering turn-boundary auto-compaction (`undefined` = rely on harness default). */
  readonly autoCompactThresholdRatio?: number | undefined;
}

export interface ModelProfileOverrides {
  readonly maxCellsSoftWarning?: number | null | undefined;
  readonly autoCompactThresholdRatio?: number | null | undefined;
}

const SMALL_PROFILE_CONFIG: ModelProfileConfig = {
  profile: "small",
  stdoutCapChars: 3_000,
  stripFences: true,
  autoExecUnawaitedCoroutines: true,
  primerTargetTokens: 450,
  maxCellsSoftWarning: DEFAULT_SMALL_MAX_CELLS_SOFT_WARNING,
  autoCompactThresholdRatio: DEFAULT_SMALL_AUTO_COMPACT_THRESHOLD_RATIO,
};

const FRONTIER_PROFILE_CONFIG: ModelProfileConfig = {
  profile: "frontier",
  stdoutCapChars: 4_000,
  stripFences: false,
  autoExecUnawaitedCoroutines: true,
  primerTargetTokens: 150,
  maxCellsSoftWarning: undefined,
  autoCompactThresholdRatio: undefined,
};

export interface ModelMetadataLike {
  readonly id?: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
  readonly cost?: { readonly input?: number; readonly output?: number };
}

const FRONTIER_EXPLICIT_RE = /(opus|sonnet|gpt-5|gpt-6|gpt-4\.5|gpt-oss-120b|o1|o3|o4|gemini-2\.5-pro|gemini-3|gemini-4|syn:large:|kimi-k3|glm-5|deepseek-v4)/i;
const SMALL_OPEN_WEIGHT_RE = /(qwen|llama|mistral|gemma|phi|deepseek-r1-distill|codellama|syn:small:|infinite:small:|inkling-2-mini|glm-4\.7-flash)/i;
const SMALL_PARAM_SIZE_RE = /(?:^|[:\-_/])([1-9]|[12]\d|3[0-2])b(?:$|[:\-_/])/i;

function applyProfileOverrides(
  base: ModelProfileConfig,
  overrides?: ModelProfileOverrides,
): ModelProfileConfig {
  if (!overrides) {
    return base;
  }
  const maxCellsSoftWarning =
    overrides.maxCellsSoftWarning === null
      ? undefined
      : overrides.maxCellsSoftWarning !== undefined
        ? overrides.maxCellsSoftWarning
        : base.maxCellsSoftWarning;
  const autoCompactThresholdRatio =
    overrides.autoCompactThresholdRatio === null
      ? undefined
      : overrides.autoCompactThresholdRatio !== undefined
        ? overrides.autoCompactThresholdRatio
        : base.autoCompactThresholdRatio;
  return {
    ...base,
    maxCellsSoftWarning,
    autoCompactThresholdRatio,
  };
}

/**
 * Return the default `ModelProfileConfig` for a known tier, with optional
 * guardrail overrides applied.
 */
export function getModelProfileConfig(
  profile: ModelProfile,
  overrides?: ModelProfileOverrides,
): ModelProfileConfig {
  const base = profile === "small" ? SMALL_PROFILE_CONFIG : FRONTIER_PROFILE_CONFIG;
  return applyProfileOverrides(base, overrides);
}

/**
 * Compute the token threshold at which auto-compaction should trigger for a
 * given `contextWindow` and `thresholdRatio`, or `undefined` when disabled.
 */
export function computeAutoCompactThresholdTokens(
  contextWindow: number | undefined,
  thresholdRatio: number | undefined,
): number | undefined {
  if (
    contextWindow === undefined ||
    thresholdRatio === undefined ||
    !Number.isFinite(contextWindow) ||
    !Number.isFinite(thresholdRatio) ||
    contextWindow <= 0 ||
    thresholdRatio <= 0 ||
    thresholdRatio > 1
  ) {
    return undefined;
  }
  return Math.floor(contextWindow * thresholdRatio);
}

/**
 * Return true when `estimatedTokens` has reached or exceeded the configured
 * auto-compaction threshold for `contextWindow`.
 */
export function shouldAutoCompact(
  estimatedTokens: number,
  contextWindow: number | undefined,
  configOrRatio: Pick<ModelProfileConfig, "autoCompactThresholdRatio"> | number | undefined,
): boolean {
  const ratio =
    typeof configOrRatio === "number"
      ? configOrRatio
      : configOrRatio?.autoCompactThresholdRatio;
  const threshold = computeAutoCompactThresholdTokens(contextWindow, ratio);
  return threshold !== undefined && estimatedTokens >= threshold;
}

/**
 * Format a single-line soft cell-budget wrap-up nudge appended to `repl_exec`
 * tool output once a turn reaches `maxCellsSoftWarning`.
 */
export function formatCellBudgetHint(turnCellCount: number, maxCellsSoftWarning: number): string {
  return `[repl-budget] Soft cell budget reached (${turnCellCount}/${maxCellsSoftWarning} cells this turn): wrap up, summarize progress, and return your final answer.`;
}

/**
 * Resolve model-tier ergonomics configuration (`small` vs `frontier`) using the
 * harness manifest's `modelProfiles` rules plus model metadata/open-weight heuristics.
 */
export function resolveModelProfile(
  model: string | ModelMetadataLike | undefined,
  manifest: HarnessManifest = DEFAULT_HARNESS_MANIFEST,
  overrides?: ModelProfileOverrides,
): ModelProfileConfig {
  const modelId = typeof model === "string" ? model : (model?.id ?? "");
  const manifestTier = classifyModelProfile(modelId, manifest);
  if (manifestTier === "small") {
    return applyProfileOverrides(SMALL_PROFILE_CONFIG, overrides);
  }
  if (FRONTIER_EXPLICIT_RE.test(modelId)) {
    return applyProfileOverrides(FRONTIER_PROFILE_CONFIG, overrides);
  }
  if (typeof model === "object" && model !== null) {
    if (model.contextWindow !== undefined && model.contextWindow <= 65_536) {
      return applyProfileOverrides(SMALL_PROFILE_CONFIG, overrides);
    }
    if (model.reasoning === false && SMALL_PARAM_SIZE_RE.test(modelId)) {
      return applyProfileOverrides(SMALL_PROFILE_CONFIG, overrides);
    }
  }
  if (SMALL_OPEN_WEIGHT_RE.test(modelId) && (SMALL_PARAM_SIZE_RE.test(modelId) || !/70b|72b|405b|235b/i.test(modelId))) {
    return applyProfileOverrides(SMALL_PROFILE_CONFIG, overrides);
  }
  return applyProfileOverrides(FRONTIER_PROFILE_CONFIG, overrides);
}
