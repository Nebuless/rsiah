import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  arr,
  compile,
  int,
  num,
  map,
  obj,
  oneOf,
  opt,
  str,
  type Static,
} from "./adapters/schema.js";

export type ModelProfileTier = "small" | "frontier";

export function isModelProfile(value: string): value is ModelProfileTier {
  return value === "small" || value === "frontier";
}

const ModelProfileEntrySchema = obj({
  pattern: str({ minLength: 1 }),
  tier: oneOf(["small", "frontier"]),
});

const ManifestBudgetsSchema = obj({
  maxSessionTurns: int({ minimum: 1 }),
  maxWallClockMs: int({ minimum: 1000 }),
  maxCostUsd: num({ minimum: 0 }),
  maxSubagentDepth: int({ minimum: 1 }),
  maxConcurrentAgents: int({ minimum: 1 }),
});

const ManifestAliasesSchema = obj(
  {
    fast: str({ minLength: 1 }),
    coder: str({ minLength: 1 }),
    reviewer: str({ minLength: 1 }),
    oracle: str({ minLength: 1 }),
    optimizer: str({ minLength: 1 }),
    "local-small": str({ minLength: 1 }),
  },
  { open: true },
);

export const McpServerConfigSchema = obj({
  command: str({ minLength: 1 }),
  args: opt(arr(str())),
  env: opt(map(str())),
});
export type McpServerConfig = Static<typeof McpServerConfigSchema>;

export const HarnessManifestSchema = obj(
  {
    version: str({ minLength: 1 }),
    defaultModel: str({ minLength: 1 }),
    aliases: ManifestAliasesSchema,
    modelProfiles: arr(ModelProfileEntrySchema),
    budgets: ManifestBudgetsSchema,
    rsiGatePaths: opt(arr(str({ minLength: 1 }))),
    mcpServers: opt(map(McpServerConfigSchema)),
    providerFallbacks: opt(arr(str({ minLength: 1 }))),
  },
  { open: true },
);

export type HarnessManifest = Static<typeof HarnessManifestSchema> & {
  readonly aliases: Static<typeof ManifestAliasesSchema> &
    Record<string, string>;
};

const manifestValidator = compile(HarnessManifestSchema);

export class ManifestValidationError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[]) {
    super(message);
    this.name = "ManifestValidationError";
    this.issues = issues;
  }
}

export const DEFAULT_HARNESS_MANIFEST: HarnessManifest = {
  version: "1.0.0",
  defaultModel: "anthropic/claude-sonnet-4-5",
  aliases: {
    fast: "anthropic/claude-haiku-4-5",
    coder: "anthropic/claude-sonnet-4-5",
    reviewer: "anthropic/claude-sonnet-4-5",
    oracle: "anthropic/claude-opus-4-5",
    optimizer: "anthropic/claude-opus-4-5",
    "local-small": "custom.local/qwen2.5-coder",
  },
  modelProfiles: [
    { pattern: "*opus*", tier: "frontier" },
    { pattern: "*sonnet*", tier: "frontier" },
    { pattern: "*gpt-5*", tier: "frontier" },
    { pattern: "*deepseek-v4*", tier: "frontier" },
    { pattern: "*glm-5*", tier: "frontier" },
    { pattern: "*kimi-k3*", tier: "frontier" },
    { pattern: "*syn:large:*", tier: "frontier" },
    { pattern: "*gemini-2.5-flash*", tier: "frontier" },
    { pattern: "*gemini-2.5-pro*", tier: "frontier" },
    { pattern: "*gemini-3*", tier: "frontier" },
    { pattern: "*haiku*", tier: "small" },
    { pattern: "*mini*", tier: "small" },
    { pattern: "*flash*", tier: "small" },
    { pattern: "local-small", tier: "small" },
    { pattern: "custom.local/*", tier: "small" },
  ],
  budgets: {
    maxSessionTurns: 60,
    maxWallClockMs: 1_800_000,
    maxCostUsd: 10.0,
    maxSubagentDepth: 3,
    maxConcurrentAgents: 6,
  },
  rsiGatePaths: ["evals/regression-suite.json"],
};

/**
 * Validate a parsed manifest object against `HarnessManifestSchema` via `@earendil-works/pi-schema`.
 */
export function validateHarnessManifest(input: unknown): HarnessManifest {
  const result = manifestValidator.validate(input);
  if (!result.ok) {
    const issues = result.errors.map(
      (err) => `${err.path || "<root>"}: ${err.message}`,
    );
    throw new ManifestValidationError(
      `Invalid harness manifest.json: ${issues.join("; ")}`,
      issues,
    );
  }

  const extraAliasIssues: string[] = [];
  for (const [aliasKey, aliasVal] of Object.entries(result.value.aliases)) {
    if (typeof aliasVal !== "string" || aliasVal.trim().length === 0) {
      extraAliasIssues.push(
        `/aliases/${aliasKey}: alias value must be a non-empty string`,
      );
    }
  }
  if (extraAliasIssues.length > 0) {
    throw new ManifestValidationError(
      `Invalid harness manifest.json aliases: ${extraAliasIssues.join("; ")}`,
      extraAliasIssues,
    );
  }

  return result.value as HarnessManifest;
}

/**
 * Load and validate `<harnessDir>/manifest.json`.
 */
export async function loadHarnessManifest(
  harnessDir: string,
): Promise<HarnessManifest> {
  const manifestPath = path.join(harnessDir, "manifest.json");
  const raw = await readFile(manifestPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new ManifestValidationError(
      `Malformed JSON in ${manifestPath}: ${msg}`,
      [msg],
    );
  }
  return validateHarnessManifest(parsed);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Classify a model or alias string as `"small"` or `"frontier"` using `manifest.modelProfiles`.
 */
export function classifyModelProfile(
  modelId: string,
  manifest: HarnessManifest,
): ModelProfileTier {
  for (const entry of manifest.modelProfiles) {
    if (globToRegExp(entry.pattern).test(modelId)) {
      return entry.tier;
    }
  }
  return "frontier";
}
