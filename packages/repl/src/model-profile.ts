import {
  classifyModelProfile,
  DEFAULT_HARNESS_MANIFEST,
  type HarnessManifest,
  type ModelProfileTier,
} from "@harsi/core";

export type ModelProfile = ModelProfileTier;

export interface ModelProfileConfig {
  readonly profile: ModelProfile;
  readonly stdoutCapChars: number;
  readonly stripFences: boolean;
  readonly autoExecUnawaitedCoroutines: boolean;
  readonly primerTargetTokens: number;
}

const SMALL_PROFILE_CONFIG: ModelProfileConfig = {
  profile: "small",
  stdoutCapChars: 3_000,
  stripFences: true,
  autoExecUnawaitedCoroutines: true,
  primerTargetTokens: 450,
};

const FRONTIER_PROFILE_CONFIG: ModelProfileConfig = {
  profile: "frontier",
  stdoutCapChars: 4_000,
  stripFences: false,
  autoExecUnawaitedCoroutines: true,
  primerTargetTokens: 150,
};

export interface ModelMetadataLike {
  readonly id?: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
  readonly cost?: { readonly input?: number; readonly output?: number };
}

const FRONTIER_EXPLICIT_RE = /(opus|sonnet|gpt-5|gpt-4\.5|o1|o3|o4|gemini-2\.5-pro|gemini-3)/i;
const SMALL_OPEN_WEIGHT_RE = /(qwen|llama|mistral|gemma|phi|deepseek-r1-distill|codellama)/i;
const SMALL_PARAM_SIZE_RE = /(?:^|[:\-_/])([1-9]|[12]\d|3[0-2])b(?:$|[:\-_/])/i;

/**
 * Resolve model-tier ergonomics configuration (`small` vs `frontier`) using the
 * harness manifest's `modelProfiles` rules plus model metadata/open-weight heuristics.
 */
export function resolveModelProfile(
  model: string | ModelMetadataLike | undefined,
  manifest: HarnessManifest = DEFAULT_HARNESS_MANIFEST,
): ModelProfileConfig {
  const modelId = typeof model === "string" ? model : (model?.id ?? "");
  const manifestTier = classifyModelProfile(modelId, manifest);
  if (manifestTier === "small") {
    return SMALL_PROFILE_CONFIG;
  }
  if (FRONTIER_EXPLICIT_RE.test(modelId)) {
    return FRONTIER_PROFILE_CONFIG;
  }
  if (typeof model === "object" && model !== null) {
    if (model.contextWindow !== undefined && model.contextWindow <= 65_536) {
      return SMALL_PROFILE_CONFIG;
    }
    if (model.reasoning === false && SMALL_PARAM_SIZE_RE.test(modelId)) {
      return SMALL_PROFILE_CONFIG;
    }
  }
  if (SMALL_OPEN_WEIGHT_RE.test(modelId) && (SMALL_PARAM_SIZE_RE.test(modelId) || !/70b|72b|405b|235b/i.test(modelId))) {
    return SMALL_PROFILE_CONFIG;
  }
  return FRONTIER_PROFILE_CONFIG;
}
