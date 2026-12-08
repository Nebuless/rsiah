import {
  createProvider,
  MODEL_THINKING_LEVELS,
  openAICompletionsApi,
  type Model,
  type ModelCost,
  type ModelInputModality,
  type ModelThinkingLevel,
  type OpenAICompletionsCompat,
  type Provider,
  type ProviderAuth,
  type ThinkingLevelMap,
} from "@harsi/core";
import type {
  CustomModelConfig,
  CustomProviderConfig,
} from "./better-custom-bridge.js";

export const SYNTHETIC_OPENAI_BASE_URL = "https://api.synthetic.new/openai/v1";
export const SYNTHETIC_ANTHROPIC_BASE_URL = "https://api.synthetic.new/anthropic";
export const SYNTHETIC_MODELS_ENDPOINT = "https://api.synthetic.new/openai/v1/models";
export const SYNTHETIC_ENV_VAR = "SYNTHETIC_API_KEY";

const ACTIVE_THINKING_LADDER: readonly Exclude<ModelThinkingLevel, "off">[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * Return true when `baseUrl` targets the Synthetic (`synthetic.new`) API.
 */
export function isSyntheticBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  const normalized = baseUrl.trim().toLowerCase();
  return (
    normalized.includes("api.synthetic.new") ||
    normalized.includes("://synthetic.new/")
  );
}

/**
 * Return true when a model ID uses Synthetic's `syn:`, `hf:`, or `infinite:` naming conventions.
 */
export function isSyntheticModelId(modelId: string | undefined): boolean {
  if (!modelId) {
    return false;
  }
  const normalized = modelId.trim().toLowerCase();
  return (
    normalized.startsWith("syn:") ||
    normalized.startsWith("hf:") ||
    normalized.startsWith("infinite:")
  );
}

/**
 * Parse a Synthetic/OpenRouter USD-per-token price string (e.g. `"$0.0000006"` or `"0"`)
 * into Pi AI's USD-per-1M-tokens number.
 */
export function parseUsdPerTokenToPerMillion(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      return undefined;
    }
    return Math.round(raw * 1_000_000 * 1_000_000) / 1_000_000;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw.trim().replace(/^\$/, "");
  if (cleaned.length === 0) {
    return undefined;
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }
  // Convert USD/token -> USD/1M tokens with clean decimal rounding.
  return Math.round(parsed * 1_000_000 * 1_000_000) / 1_000_000;
}

/**
 * Build a `@earendil-works/pi-ai` `ThinkingLevelMap` from Synthetic's
 * `reasoning_parameters.efforts` array (e.g. `["none","low","high","xhigh","max"]`
 * or `["low","medium","xhigh"]`).
 *
 * Guarantees Harsi never sends an unsupported `reasoning_effort` value to Synthetic.
 */
export function buildThinkingLevelMapFromEfforts(
  rawEfforts: readonly unknown[] | undefined,
): ThinkingLevelMap | undefined {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) {
    return undefined;
  }

  const normalized = new Set<string>();
  for (const item of rawEfforts) {
    if (typeof item === "string" && item.trim().length > 0) {
      normalized.add(item.trim().toLowerCase());
    }
  }
  if (normalized.size === 0) {
    return undefined;
  }

  const supportedActive = ACTIVE_THINKING_LADDER.filter((level) =>
    normalized.has(level),
  );
  if (supportedActive.length === 0) {
    return undefined;
  }

  const map: Record<ModelThinkingLevel, string | null> = {
    off: normalized.has("none") ? "none" : normalized.has("off") ? "off" : null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  };

  for (const target of ACTIVE_THINKING_LADDER) {
    if (normalized.has(target)) {
      map[target] = target;
      continue;
    }
    const targetIdx = ACTIVE_THINKING_LADDER.indexOf(target);
    let best = supportedActive[0]!;
    let bestDist = Infinity;
    for (const candidate of supportedActive) {
      const candIdx = ACTIVE_THINKING_LADDER.indexOf(candidate);
      const dist = Math.abs(candIdx - targetIdx);
      const preferHigherOnTie =
        target === "high" || target === "xhigh" || target === "max";
      if (
        dist < bestDist ||
        (dist === bestDist &&
          preferHigherOnTie &&
          candIdx > ACTIVE_THINKING_LADDER.indexOf(best))
      ) {
        best = candidate;
        bestDist = dist;
      }
    }
    map[target] = best;
  }

  // Ensure every canonical level is explicitly populated.
  for (const level of MODEL_THINKING_LEVELS) {
    if (!(level in map)) {
      map[level] = null;
    }
  }

  return map;
}

export interface ParsedDiscoveredModel {
  readonly model: CustomModelConfig;
  /** Additional catalog lookup aliases (e.g. `hugging_face_id`, `openrouter.slug`). */
  readonly catalogAliases: readonly string[];
}

/**
 * Parse a single model entry returned by `/models` (supporting both standard OpenAI
 * `{ id }` items and Synthetic's rich schema with `display_name`, `context_length`,
 * `max_output_length`, `input_modalities`, `supported_features`, `reasoning_parameters`,
 * `pricing`, and `hugging_face_id`).
 */
export function parseDiscoveredModelItem(
  item: unknown,
): ParsedDiscoveredModel | undefined {
  if (typeof item === "string") {
    const id = item.trim();
    return id.length > 0 ? { model: { id, name: id }, catalogAliases: [] } : undefined;
  }
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return undefined;
  }
  const rec = item as Record<string, unknown>;
  const rawId =
    typeof rec.id === "string" && rec.id.trim().length > 0
      ? rec.id.trim()
      : typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim().replace(/^models\//, "")
        : undefined;
  if (!rawId) {
    return undefined;
  }

  const displayName =
    typeof rec.display_name === "string" && rec.display_name.trim().length > 0
      ? rec.display_name.trim()
      : typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim()
        : rawId;

  const contextWindow =
    typeof rec.context_length === "number" && Number.isFinite(rec.context_length) && rec.context_length > 0
      ? rec.context_length
      : typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) && rec.contextWindow > 0
        ? rec.contextWindow
        : undefined;

  const maxTokens =
    typeof rec.max_output_length === "number" && Number.isFinite(rec.max_output_length) && rec.max_output_length > 0
      ? rec.max_output_length
      : typeof rec.max_tokens === "number" && Number.isFinite(rec.max_tokens) && rec.max_tokens > 0
        ? rec.max_tokens
        : typeof rec.maxTokens === "number" && Number.isFinite(rec.maxTokens) && rec.maxTokens > 0
          ? rec.maxTokens
          : undefined;

  let input: ModelInputModality[] | undefined;
  if (Array.isArray(rec.input_modalities)) {
    const mods: ModelInputModality[] = [];
    if (rec.input_modalities.includes("text")) {
      mods.push("text");
    }
    if (rec.input_modalities.includes("image")) {
      mods.push("image");
    }
    if (mods.length > 0) {
      input = mods;
    }
  }

  const reasoningParams =
    typeof rec.reasoning_parameters === "object" &&
    rec.reasoning_parameters !== null &&
    !Array.isArray(rec.reasoning_parameters)
      ? (rec.reasoning_parameters as Record<string, unknown>)
      : undefined;
  const thinkingLevelMap = buildThinkingLevelMapFromEfforts(
    Array.isArray(reasoningParams?.efforts) ? reasoningParams.efforts : undefined,
  );

  const supportedFeatures = Array.isArray(rec.supported_features)
    ? rec.supported_features.filter((f): f is string => typeof f === "string")
    : [];
  const reasoning =
    typeof rec.reasoning === "boolean"
      ? rec.reasoning
      : supportedFeatures.includes("reasoning") || thinkingLevelMap !== undefined
        ? true
        : undefined;

  let cost: ModelCost | undefined;
  if (
    typeof rec.pricing === "object" &&
    rec.pricing !== null &&
    !Array.isArray(rec.pricing)
  ) {
    const pricing = rec.pricing as Record<string, unknown>;
    const inputCost = parseUsdPerTokenToPerMillion(pricing.prompt);
    const outputCost = parseUsdPerTokenToPerMillion(pricing.completion);
    const cacheReadCost = parseUsdPerTokenToPerMillion(pricing.input_cache_reads);
    const cacheWriteCost = parseUsdPerTokenToPerMillion(pricing.input_cache_writes);
    if (
      inputCost !== undefined ||
      outputCost !== undefined ||
      cacheReadCost !== undefined ||
      cacheWriteCost !== undefined
    ) {
      cost = {
        input: inputCost ?? 0,
        output: outputCost ?? 0,
        cacheRead: cacheReadCost ?? 0,
        cacheWrite: cacheWriteCost ?? 0,
      };
    }
  }

  const catalogAliases: string[] = [];
  if (typeof rec.hugging_face_id === "string" && rec.hugging_face_id.trim().length > 0) {
    catalogAliases.push(rec.hugging_face_id.trim());
  }
  if (
    typeof rec.openrouter === "object" &&
    rec.openrouter !== null &&
    !Array.isArray(rec.openrouter)
  ) {
    const slug = (rec.openrouter as Record<string, unknown>).slug;
    if (typeof slug === "string" && slug.trim().length > 0) {
      catalogAliases.push(slug.trim());
    }
  }

  const model: CustomModelConfig = {
    id: rawId,
    name: displayName,
    ...(input ? { input } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(cost ? { cost } : {}),
  };

  return { model, catalogAliases };
}

/**
 * Infer safe `OpenAICompletionsCompat` defaults for Synthetic.new endpoints and
 * Synthetic-routed open-weight models (`syn:*`, `hf:*`, `infinite:*`).
 *
 * Explicit provider/model `compat` entries always take precedence over these defaults.
 */
export function inferSyntheticOpenAICompat(
  baseUrl: string | undefined,
  model: Pick<CustomModelConfig, "id" | "reasoning">,
): OpenAICompletionsCompat | undefined {
  const isSyntheticHost = isSyntheticBaseUrl(baseUrl);
  const isSyntheticModel = isSyntheticModelId(model.id);
  if (!isSyntheticHost && !isSyntheticModel) {
    return undefined;
  }

  const isReasoning = model.reasoning !== false;
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsUsageInStreaming: true,
    ...(isReasoning
      ? {
          supportsReasoningEffort: true,
          // Preserve reasoning_content across multi-turn tool-calling loops for
          // DeepSeek / Kimi / GLM / Qwen / Inkling models served via Synthetic.
          requiresReasoningContentOnAssistantMessages: true,
        }
      : {}),
  };
}

/**
 * Built-in catalog of always-on Synthetic.new models (used as Day-1 defaults before
 * live `/models` discovery runs).
 */
export const SYNTHETIC_DEFAULT_MODELS: readonly CustomModelConfig<"openai-completions">[] = [
  {
    id: "syn:large:text",
    name: "syn:large:text (DeepSeek V4.1 Flash)",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "none",
      "low",
      "high",
      "xhigh",
      "max",
    ]),
    contextWindow: 524_288,
    maxTokens: 65_536,
    cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
  },
  {
    id: "syn:small:text",
    name: "syn:small:text (GLM 4.7 Flash)",
    input: ["text"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "none",
      "low",
      "medium",
      "high",
    ]),
    contextWindow: 196_608,
    maxTokens: 65_536,
    cost: { input: 0.1, output: 0.5, cacheRead: 0.02, cacheWrite: 0 },
  },
  {
    id: "syn:large:vision",
    name: "syn:large:vision (Kimi K3.1 Pro)",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts(["low", "high", "max"]),
    contextWindow: 524_288,
    maxTokens: 65_536,
    cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 0 },
  },
  {
    id: "syn:small:vision",
    name: "syn:small:vision (Inkling 2 Mini)",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "low",
      "medium",
      "xhigh",
    ]),
    contextWindow: 1_024_000,
    maxTokens: 65_536,
    cost: { input: 0.08, output: 0.4, cacheRead: 0.02, cacheWrite: 0 },
  },
  {
    id: "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
    name: "DeepSeek V4.1 Flash 10/17",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "none",
      "low",
      "high",
      "xhigh",
      "max",
    ]),
    contextWindow: 524_288,
    maxTokens: 65_536,
    cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
  },
  {
    id: "hf:moonshotai/Kimi-K3.1-Pro",
    name: "Kimi K3.1 Pro",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts(["low", "high", "max"]),
    contextWindow: 524_288,
    maxTokens: 65_536,
    cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 0 },
  },
  {
    id: "hf:zai-org/GLM-5.3",
    name: "GLM 5.3",
    input: ["text"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts(["low", "high", "max"]),
    contextWindow: 524_288,
    maxTokens: 65_536,
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  },
  {
    id: "hf:zai-org/GLM-5.3-Flash",
    name: "GLM 5.3 Flash",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts(["low", "high", "max"]),
    contextWindow: 524_288,
    maxTokens: 65_536,
    cost: { input: 0.15, output: 0.5, cacheRead: 0.04, cacheWrite: 0 },
  },
  {
    id: "hf:thinkingmachines/Inkling-2-Mini",
    name: "Inkling 2 Mini",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "low",
      "medium",
      "xhigh",
    ]),
    contextWindow: 1_024_000,
    maxTokens: 65_536,
    cost: { input: 0.08, output: 0.4, cacheRead: 0.02, cacheWrite: 0 },
  },
  {
    id: "hf:Qwen/Qwen3.8-27B",
    name: "Qwen 3.8 27B",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "low",
      "medium",
      "xhigh",
    ]),
    contextWindow: 262_144,
    maxTokens: 65_536,
    cost: { input: 0.45, output: 2.2, cacheRead: 0.09, cacheWrite: 0 },
  },
  {
    id: "hf:openai/gpt-oss-120b",
    name: "GPT-OSS-120B",
    input: ["text"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "none",
      "low",
      "medium",
      "high",
    ]),
    contextWindow: 131_072,
    maxTokens: 65_536,
    cost: { input: 0.1, output: 0.1, cacheRead: 0.02, cacheWrite: 0 },
  },
  {
    id: "hf:zai-org/GLM-4.7-Flash",
    name: "GLM 4.7 Flash",
    input: ["text"],
    reasoning: true,
    thinkingLevelMap: buildThinkingLevelMapFromEfforts([
      "none",
      "low",
      "medium",
      "high",
    ]),
    contextWindow: 196_608,
    maxTokens: 65_536,
    cost: { input: 0.1, output: 0.5, cacheRead: 0.02, cacheWrite: 0 },
  },
];

/**
 * Ready-to-use `better-custom` preset for Synthetic.new's OpenAI-compatible endpoint.
 */
export const SYNTHETIC_OPENAI_PROVIDER_PRESET: CustomProviderConfig<"openai-completions"> = {
  slug: "synthetic",
  name: "Synthetic (OpenAI-Compatible)",
  protocol: "openai-completions",
  baseUrl: SYNTHETIC_OPENAI_BASE_URL,
  authMode: "bearer",
  envVar: SYNTHETIC_ENV_VAR,
  modelsEndpoint: SYNTHETIC_MODELS_ENDPOINT,
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: true,
    supportsUsageInStreaming: true,
    requiresReasoningContentOnAssistantMessages: true,
  },
  models: SYNTHETIC_DEFAULT_MODELS,
};

/**
 * Ready-to-use `better-custom` preset for Synthetic.new's Anthropic-compatible endpoint.
 */
export const SYNTHETIC_ANTHROPIC_PROVIDER_PRESET: CustomProviderConfig<"anthropic-messages"> = {
  slug: "synthetic-anthropic",
  name: "Synthetic (Anthropic-Compatible)",
  protocol: "anthropic-messages",
  baseUrl: SYNTHETIC_ANTHROPIC_BASE_URL,
  authMode: "x-api-key",
  envVar: SYNTHETIC_ENV_VAR,
  modelsEndpoint: SYNTHETIC_MODELS_ENDPOINT,
  models: SYNTHETIC_DEFAULT_MODELS.map((m) => ({
    id: m.id,
    name: m.name,
    input: m.input,
    reasoning: m.reasoning,
    thinkingLevelMap: m.thinkingLevelMap,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: m.cost,
  })),
};

/**
 * Build a first-class built-in `synthetic` provider backed by `SYNTHETIC_API_KEY`
 * (or stored `synthetic` credential) so users can immediately select
 * `synthetic/syn:large:text`, `synthetic/hf:moonshotai/Kimi-K3.1-Pro`, etc.
 */
export function createBuiltinSyntheticProvider(
  resolveStoredApiKey?: () => Promise<string | undefined>,
): Provider<"openai-completions"> {
  const auth: ProviderAuth = {
    apiKey: {
      name: "Synthetic API key",
      resolve: async ({ ctx }) => {
        const stored = resolveStoredApiKey ? await resolveStoredApiKey() : undefined;
        const envKey = await ctx.env(SYNTHETIC_ENV_VAR);
        const apiKey = stored ?? envKey;
        if (!apiKey) {
          return undefined;
        }
        return {
          auth: { apiKey },
          source: stored ? "credentials:synthetic" : SYNTHETIC_ENV_VAR,
        };
      },
    },
  };

  const models: Model<"openai-completions">[] = SYNTHETIC_DEFAULT_MODELS.map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    api: "openai-completions",
    provider: "synthetic",
    baseUrl: SYNTHETIC_OPENAI_BASE_URL,
    input: m.input ? [...m.input] : ["text"],
    cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: m.reasoning ?? true,
    ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
    contextWindow: m.contextWindow ?? 128_000,
    maxTokens: m.maxTokens ?? 65_536,
    compat: inferSyntheticOpenAICompat(SYNTHETIC_OPENAI_BASE_URL, m),
  }));

  return createProvider({
    id: "synthetic",
    name: "Synthetic",
    baseUrl: SYNTHETIC_OPENAI_BASE_URL,
    auth,
    models,
    api: openAICompletionsApi(),
  });
}
