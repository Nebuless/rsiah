import path from "node:path";
import {
  anthropicMessagesApi,
  type AnthropicMessagesCompat,
  createProvider,
  googleGenerativeAIApi,
  type GoogleCompat,
  type Model,
  type ModelCost,
  type ModelInputModality,
  type MutableModels,
  openAICompletionsApi,
  type OpenAICompletionsCompat,
  openAIResponsesApi,
  type OpenAIResponsesCompat,
  type Provider,
  type ProviderAuth,
  type ProviderStreams,
  type ThinkingLevelMap,
} from "@harsi/core";
import {
  readJsonFileOrDefault,
  withFileLock,
  writeFileAtomic,
} from "./atomic-fs.js";
import {
  inferSyntheticOpenAICompat,
  parseDiscoveredModelItem,
  type ParsedDiscoveredModel,
} from "./synthetic-compat.js";

export type CustomProtocolApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export type CustomAuthMode = "api_key" | "bearer" | "x-api-key" | "none";

export interface CustomProtocolCompatMap {
  readonly "openai-completions": OpenAICompletionsCompat;
  readonly "openai-responses": OpenAIResponsesCompat;
  readonly "anthropic-messages": AnthropicMessagesCompat;
  readonly "google-generative-ai": GoogleCompat;
}

export interface CustomModelConfig<
  TProtocol extends CustomProtocolApi = CustomProtocolApi,
> {
  readonly id: string;
  readonly name?: string;
  readonly input?: readonly ModelInputModality[];
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: ThinkingLevelMap;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly cost?: ModelCost;
  readonly headers?: Readonly<Record<string, string>>;
  readonly compat?: CustomProtocolCompatMap[TProtocol];
}

export type CustomProviderConfig<
  TProtocol extends CustomProtocolApi = CustomProtocolApi,
> = TProtocol extends CustomProtocolApi
  ? {
      readonly slug: string;
      readonly name: string;
      readonly protocol: TProtocol;
      readonly baseUrl: string;
      readonly authMode?: CustomAuthMode;
      readonly envVar?: string;
      readonly modelsEndpoint?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly compat?: CustomProtocolCompatMap[TProtocol];
      readonly models: readonly CustomModelConfig<TProtocol>[];
    }
  : never;

export interface CustomProviderSecret {
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface CustomProvidersFile {
  readonly version: 1;
  readonly providers: readonly CustomProviderConfig[];
}

export interface CustomProviderSyncEntry {
  readonly syncedAt: number;
  readonly discoveredModels: readonly CustomModelConfig[];
  readonly modelsDevMatchedCount: number;
}

export interface CustomProviderSyncFile {
  readonly version: 1;
  readonly providers: Readonly<Record<string, CustomProviderSyncEntry>>;
}

export interface ModelsDevSyncResult extends CustomProviderSyncFile {
  readonly offline: boolean;
  readonly warning?: string;
}

export type CustomProvidersAuthFile = Record<string, CustomProviderSecret>;

export interface BetterCustomPaths {
  readonly configPath: string;
  readonly syncPath: string;
  readonly authPath: string;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const FORBIDDEN_CONFIG_KEYS = new Set([
  "apiKey",
  "api_key",
  "secret",
  "token",
  "accessToken",
  "refreshToken",
  "password",
]);

const DEFAULT_COST: ModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export function getBetterCustomPaths(piHome: string): BetterCustomPaths {
  const resolved = path.resolve(piHome);
  const base = path.join(resolved, "harness", "providers", "better-custom");
  return {
    configPath: path.join(base, "custom-providers.json"),
    syncPath: path.join(base, "custom-provider-sync.json"),
    authPath: path.join(resolved, "credentials", "custom-providers-auth.json"),
  };
}

export function normalizeCustomSlug(rawSlug: string): string {
  const withoutPrefix = rawSlug.startsWith("custom.")
    ? rawSlug.slice("custom.".length)
    : rawSlug;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(withoutPrefix)) {
    throw new Error(
      `Invalid custom provider slug '${rawSlug}': must match /^[a-z0-9][a-z0-9_-]*$/`,
    );
  }
  return withoutPrefix;
}

export function toCustomProviderId(rawSlug: string): string {
  return `custom.${normalizeCustomSlug(rawSlug)}`;
}

function assertNoSecretFieldsInNonSecretConfig(
  value: unknown,
  pathLabel: string,
): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertNoSecretFieldsInNonSecretConfig(item, `${pathLabel}[${index}]`);
    });
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) {
      throw new Error(
        `Secret field '${key}' is forbidden in non-secret config at ${pathLabel}`,
      );
    }
    if (key === "headers" && typeof nested === "object" && nested !== null) {
      for (const headerName of Object.keys(nested)) {
        const lower = headerName.toLowerCase();
        if (
          lower === "authorization" ||
          lower === "x-api-key" ||
          lower === "api-key"
        ) {
          throw new Error(
            `Secret header '${headerName}' is forbidden in non-secret config at ${pathLabel}.headers`,
          );
        }
      }
    }
    assertNoSecretFieldsInNonSecretConfig(nested, `${pathLabel}.${key}`);
  }
}

export async function readCustomProvidersConfig(
  piHome: string,
): Promise<CustomProvidersFile> {
  const { configPath } = getBetterCustomPaths(piHome);
  const data = await readJsonFileOrDefault<CustomProvidersFile>(configPath, {
    version: 1,
    providers: [],
  });
  return {
    version: 1,
    providers: data.providers ?? [],
  };
}

export async function readCustomProviderSyncFile(
  piHome: string,
): Promise<CustomProviderSyncFile> {
  const { syncPath } = getBetterCustomPaths(piHome);
  const data = await readJsonFileOrDefault<CustomProviderSyncFile>(syncPath, {
    version: 1,
    providers: {},
  });
  return {
    version: 1,
    providers: data.providers ?? {},
  };
}

export async function readCustomProvidersAuth(
  piHome: string,
): Promise<CustomProvidersAuthFile> {
  const { authPath } = getBetterCustomPaths(piHome);
  return withFileLock(
    authPath,
    async () => readJsonFileOrDefault<CustomProvidersAuthFile>(authPath, {}),
    { initialContent: "{}\n", mode: 0o600 },
  );
}

/**
 * Upsert a custom provider configuration (`custom-providers.json`) and optionally
 * persist its secret credentials strictly inside `<piHome>/credentials/custom-providers-auth.json` (`0600`).
 */
export async function upsertCustomProvider(
  piHome: string,
  config: CustomProviderConfig,
  secret?: CustomProviderSecret,
  options: { readonly createOnly?: boolean } = {},
): Promise<CustomProviderConfig> {
  const slug = normalizeCustomSlug(config.slug);
  assertNoSecretFieldsInNonSecretConfig(config, `provider(${slug})`);

  const normalizedConfig: CustomProviderConfig = {
    ...config,
    slug,
  };

  const { configPath, authPath } = getBetterCustomPaths(piHome);

  await withFileLock(
    configPath,
    async () => {
      const existing = await readCustomProvidersConfig(piHome);
      const filtered = existing.providers.filter(
        (item) => normalizeCustomSlug(item.slug) !== slug,
      );
      if (options.createOnly && filtered.length !== existing.providers.length) {
        throw new Error(`Provider custom.${slug} already exists; existing configuration was not changed.`);
      }
      const updated: CustomProvidersFile = {
        version: 1,
        providers: [...filtered, normalizedConfig],
      };
      await writeFileAtomic(
        configPath,
        `${JSON.stringify(updated, null, 2)}\n`,
        0o644,
      );
    },
    { initialContent: '{\n  "version": 1,\n  "providers": []\n}\n', mode: 0o644 },
  );

  if (secret !== undefined) {
    const providerId = toCustomProviderId(slug);
    await withFileLock(
      authPath,
      async () => {
        const authMap = await readJsonFileOrDefault<CustomProvidersAuthFile>(
          authPath,
          {},
        );
        const updatedAuth: CustomProvidersAuthFile = {
          ...authMap,
          [providerId]: {
            ...(secret.apiKey !== undefined ? { apiKey: secret.apiKey } : {}),
            ...(secret.headers !== undefined
              ? { headers: { ...secret.headers } }
              : {}),
          },
        };
        await writeFileAtomic(
          authPath,
          `${JSON.stringify(updatedAuth, null, 2)}\n`,
          0o600,
        );
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  return normalizedConfig;
}

export async function removeCustomProvider(
  piHome: string,
  rawSlug: string,
): Promise<void> {
  const slug = normalizeCustomSlug(rawSlug);
  const providerId = toCustomProviderId(slug);
  const { configPath, syncPath, authPath } = getBetterCustomPaths(piHome);

  await withFileLock(
    configPath,
    async () => {
      const existing = await readCustomProvidersConfig(piHome);
      const updated: CustomProvidersFile = {
        version: 1,
        providers: existing.providers.filter(
          (item) => normalizeCustomSlug(item.slug) !== slug,
        ),
      };
      await writeFileAtomic(
        configPath,
        `${JSON.stringify(updated, null, 2)}\n`,
        0o644,
      );
    },
    { initialContent: '{\n  "version": 1,\n  "providers": []\n}\n', mode: 0o644 },
  );

  await withFileLock(
    syncPath,
    async () => {
      const syncData = await readCustomProviderSyncFile(piHome);
      const nextProviders: Record<string, CustomProviderSyncEntry> = {};
      for (const [key, val] of Object.entries(syncData.providers)) {
        if (key !== providerId) {
          nextProviders[key] = val;
        }
      }
      await writeFileAtomic(
        syncPath,
        `${JSON.stringify({ version: 1, providers: nextProviders }, null, 2)}\n`,
        0o644,
      );
    },
    { initialContent: '{\n  "version": 1,\n  "providers": {}\n}\n', mode: 0o644 },
  );

  await withFileLock(
    authPath,
    async () => {
      const authMap = await readJsonFileOrDefault<CustomProvidersAuthFile>(
        authPath,
        {},
      );
      const nextAuth: CustomProvidersAuthFile = {};
      for (const [key, val] of Object.entries(authMap)) {
        if (key !== providerId) {
          nextAuth[key] = val;
        }
      }
      await writeFileAtomic(
        authPath,
        `${JSON.stringify(nextAuth, null, 2)}\n`,
        0o600,
      );
    },
    { initialContent: "{}\n", mode: 0o600 },
  );
}

function buildDiscoveryHeaders(
  entry: CustomProviderConfig,
  secret: CustomProviderSecret | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(entry.headers ?? {}),
    ...(secret?.headers ?? {}),
  };
  const apiKey =
    secret?.apiKey ?? (entry.envVar ? process.env[entry.envVar] : undefined);
  if (apiKey && entry.authMode !== "none") {
    if (entry.protocol === "google-generative-ai") {
      headers["x-goog-api-key"] = apiKey;
    } else if (entry.protocol === "anthropic-messages" || entry.authMode === "x-api-key") {
      headers["x-api-key"] = apiKey;
    } else {
      headers["authorization"] = `Bearer ${apiKey}`;
    }
  }
  return headers;
}

function extractDiscoveredModels(payload: unknown): ParsedDiscoveredModel[] {
  if (typeof payload !== "object" || payload === null) {
    return [];
  }
  const objPayload = payload as {
    readonly data?: readonly unknown[];
    readonly models?: readonly unknown[];
  };
  const list = Array.isArray(objPayload.data)
    ? objPayload.data
    : Array.isArray(objPayload.models)
      ? objPayload.models
      : [];

  const parsed: ParsedDiscoveredModel[] = [];
  for (const item of list) {
    const model = parseDiscoveredModelItem(item);
    if (model) {
      parsed.push(model);
    }
  }
  return parsed;
}

/**
 * Discover models from `<baseUrl>/models` (or `entry.modelsEndpoint`) using
 * non-secret config + secret credentials, writing discovered metadata ONLY to
 * `custom-provider-sync.json` (never writing secrets).
 */
export interface ModelsDevCatalogFile {
  readonly version: 1;
  readonly syncedAt: number;
  readonly models: Readonly<Record<string, CustomModelConfig>>;
}

function getModelsDevCatalogPath(piHome: string): string {
  return path.join(path.resolve(piHome), "run", "models-dev-catalog.json");
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as Partial<T>;
}

async function readModelsDevCatalogMap(
  piHome: string,
): Promise<Map<string, CustomModelConfig>> {
  const catalogPath = getModelsDevCatalogPath(piHome);
  try {
    const parsed = await readJsonFileOrDefault<ModelsDevCatalogFile | null>(
      catalogPath,
      null,
    );
    if (!parsed || typeof parsed.models !== "object" || parsed.models === null) {
      return new Map();
    }
    const map = new Map<string, CustomModelConfig>();
    for (const [key, entry] of Object.entries(parsed.models)) {
      if (entry && typeof entry.id === "string") {
        map.set(key, entry);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

export async function discoverCustomProviderModels(
  piHome: string,
  rawSlug: string,
  options: {
    readonly fetchImpl?: FetchLike;
    readonly signal?: AbortSignal;
  } = {},
): Promise<readonly CustomModelConfig[]> {
  const slug = normalizeCustomSlug(rawSlug);
  const providerId = toCustomProviderId(slug);
  const config = await readCustomProvidersConfig(piHome);
  const entry = config.providers.find(
    (item) => normalizeCustomSlug(item.slug) === slug,
  );
  if (!entry) {
    throw new Error(`Unknown custom provider '${providerId}'`);
  }

  const authMap = await readCustomProvidersAuth(piHome);
  const secret = authMap[providerId];
  const fetchFn = options.fetchImpl ?? fetch;

  const base = entry.baseUrl.replace(/\/+$/, "");
  const endpoint = entry.modelsEndpoint
    ? entry.modelsEndpoint
    : `${base}/models`;

  const response = await fetchFn(endpoint, {
    method: "GET",
    headers: buildDiscoveryHeaders(entry, secret),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!response.ok) {
    throw new Error(
      `Model discovery failed for ${providerId} (${response.status} ${response.statusText})`,
    );
  }

  const payload = (await response.json()) as unknown;
  const parsedItems = extractDiscoveredModels(payload);
  const catalog = await readModelsDevCatalogMap(piHome);

  const { syncPath } = getBetterCustomPaths(piHome);
  return withFileLock(
    syncPath,
    async () => {
      const existingSync = await readCustomProviderSyncFile(piHome);
      const prev = existingSync.providers[providerId];
      const prevById = new Map(
        (prev?.discoveredModels ?? []).map((item) => [item.id, item]),
      );
      let matchedCount = 0;
      const discoveredModels: CustomModelConfig[] = parsedItems.map(
        ({ model: discovered, catalogAliases }) => {
          const prevItem = prevById.get(discovered.id);
          const merged: CustomModelConfig = prevItem
            ? { ...prevItem, ...stripUndefined(discovered) }
            : discovered;
          const meta = lookupCatalogMetadata(
            catalog,
            discovered.id,
            catalogAliases,
          );
          if (meta) {
            matchedCount += 1;
          }
          return applyCatalogMetadata(merged, meta);
        },
      );
      const nextEntry: CustomProviderSyncEntry = {
        syncedAt: Date.now(),
        discoveredModels,
        modelsDevMatchedCount:
          matchedCount > 0 ? matchedCount : (prev?.modelsDevMatchedCount ?? 0),
      };
      await writeFileAtomic(
        syncPath,
        `${JSON.stringify(
          {
            version: 1,
            providers: {
              ...existingSync.providers,
              [providerId]: nextEntry,
            },
          },
          null,
          2,
        )}\n`,
        0o644,
      );
      return discoveredModels;
    },
    { initialContent: '{\n  "version": 1,\n  "providers": {}\n}\n', mode: 0o644 },
  );
}

interface ModelsDevModelEntry {
  readonly id?: string;
  readonly name?: string;
  readonly reasoning?: boolean;
  readonly limit?: {
    readonly context?: number;
    readonly output?: number;
  };
  readonly cost?: {
    readonly input?: number;
    readonly output?: number;
    readonly cache_read?: number;
    readonly cache_write?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
  readonly modalities?: {
    readonly input?: readonly string[];
  };
}

interface ModelsDevProviderEntry {
  readonly models?: Readonly<Record<string, ModelsDevModelEntry>>;
}

function extractModelsDevCost(
  rawCost: ModelsDevModelEntry["cost"],
): ModelCost | undefined {
  if (!rawCost || typeof rawCost !== "object") {
    return undefined;
  }
  const hasAny =
    rawCost.input !== undefined ||
    rawCost.output !== undefined ||
    rawCost.cache_read !== undefined ||
    rawCost.cache_write !== undefined ||
    rawCost.cacheRead !== undefined ||
    rawCost.cacheWrite !== undefined;
  if (!hasAny) {
    return undefined;
  }
  return {
    input: rawCost.input ?? 0,
    output: rawCost.output ?? 0,
    cacheRead: rawCost.cache_read ?? rawCost.cacheRead ?? 0,
    cacheWrite: rawCost.cache_write ?? rawCost.cacheWrite ?? 0,
  };
}

function toCatalogModelConfig(
  id: string,
  meta: ModelsDevModelEntry,
): CustomModelConfig {
  const modalities: ModelInputModality[] = [];
  if (meta.modalities?.input?.includes("text") ?? true) {
    modalities.push("text");
  }
  if (meta.modalities?.input?.includes("image")) {
    modalities.push("image");
  }
  const cost = extractModelsDevCost(meta.cost);
  return {
    id,
    ...(meta.name ? { name: meta.name } : {}),
    ...(meta.reasoning !== undefined ? { reasoning: meta.reasoning } : {}),
    ...(meta.limit?.context !== undefined
      ? { contextWindow: meta.limit.context }
      : {}),
    ...(meta.limit?.output !== undefined
      ? { maxTokens: meta.limit.output }
      : {}),
    ...(cost ? { cost } : {}),
    ...(modalities.length > 0 ? { input: modalities } : {}),
  };
}

function insertPreferredCatalogEntry(
  index: Map<string, CustomModelConfig>,
  exactKeys: Set<string>,
  exactPricedKeys: Set<string>,
  key: string,
  candidate: CustomModelConfig,
  isExact: boolean,
): void {
  if (!key) {
    return;
  }
  const existing = index.get(key);
  const wasExact = exactKeys.has(key);
  const wasExactPriced = exactPricedKeys.has(key);
  if (isExact) {
    exactKeys.add(key);
    if (candidate.cost) {
      if (!wasExactPriced) {
        exactPricedKeys.add(key);
        index.set(key, candidate);
      }
      return;
    }
    if (!existing) {
      index.set(key, candidate);
    } else if (!wasExact) {
      index.set(
        key,
        existing.cost ? { ...candidate, cost: { ...existing.cost } } : candidate,
      );
    }
    return;
  }
  if (wasExact && existing) {
    if (!wasExactPriced && !existing.cost && candidate.cost) {
      index.set(key, { ...existing, cost: { ...candidate.cost } });
    }
    return;
  }
  if (!existing || (!existing.cost && Boolean(candidate.cost))) {
    index.set(key, candidate);
  }
}

function indexModelsDevCatalog(
  rawCatalog: unknown,
): Map<string, CustomModelConfig> {
  const index = new Map<string, CustomModelConfig>();
  const exactKeys = new Set<string>();
  const exactPricedKeys = new Set<string>();
  if (typeof rawCatalog !== "object" || rawCatalog === null || Array.isArray(rawCatalog)) {
    return index;
  }
  for (const [providerKey, providerBlock] of Object.entries(
    rawCatalog as Readonly<Record<string, ModelsDevProviderEntry>>,
  )) {
    if (
      !providerBlock ||
      typeof providerBlock !== "object" ||
      Array.isArray(providerBlock) ||
      typeof providerBlock.models !== "object" ||
      providerBlock.models === null ||
      Array.isArray(providerBlock.models)
    ) {
      continue;
    }
    for (const [modelId, meta] of Object.entries(providerBlock.models)) {
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
        continue;
      }
      const hasRawMeta =
        meta.name !== undefined ||
        meta.reasoning !== undefined ||
        meta.limit !== undefined ||
        meta.cost !== undefined ||
        meta.modalities !== undefined;
      if (!hasRawMeta) {
        continue;
      }
      const candidate = toCatalogModelConfig(modelId, meta);
      insertPreferredCatalogEntry(
        index,
        exactKeys,
        exactPricedKeys,
        modelId,
        candidate,
        true,
      );

      if (providerKey && !modelId.startsWith(`${providerKey}/`)) {
        insertPreferredCatalogEntry(
          index,
          exactKeys,
          exactPricedKeys,
          `${providerKey}/${modelId}`,
          candidate,
          false,
        );
      }

      const firstSlash = modelId.indexOf("/");
      if (firstSlash !== -1) {
        insertPreferredCatalogEntry(
          index,
          exactKeys,
          exactPricedKeys,
          modelId.slice(firstSlash + 1),
          candidate,
          false,
        );
      }
      const lastSlash = modelId.lastIndexOf("/");
      if (lastSlash > firstSlash) {
        insertPreferredCatalogEntry(
          index,
          exactKeys,
          exactPricedKeys,
          modelId.slice(lastSlash + 1),
          candidate,
          false,
        );
      }
    }
  }
  return index;
}

function lookupCatalogMetadata(
  catalog: ReadonlyMap<string, CustomModelConfig>,
  modelId: string,
  extraAliases: readonly string[] = [],
): CustomModelConfig | undefined {
  if (catalog.size === 0) {
    return undefined;
  }
  const seeds: string[] = [modelId, ...extraAliases];
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (key: string) => {
    if (key.length > 0 && !seen.has(key)) {
      seen.add(key);
      candidates.push(key);
    }
  };
  for (const seed of seeds) {
    pushCandidate(seed);
    if (seed.startsWith("hf:")) {
      const withoutHf = seed.slice("hf:".length);
      pushCandidate(withoutHf);
    }
    const normalizedSeed = seed.startsWith("hf:") ? seed.slice("hf:".length) : seed;
    const firstSlash = normalizedSeed.indexOf("/");
    if (firstSlash !== -1) {
      pushCandidate(normalizedSeed.slice(firstSlash + 1));
    }
    const lastSlash = normalizedSeed.lastIndexOf("/");
    if (lastSlash > firstSlash) {
      pushCandidate(normalizedSeed.slice(lastSlash + 1));
    }
  }

  let firstMatch: CustomModelConfig | undefined;
  for (const key of candidates) {
    const hit = catalog.get(key);
    if (!hit) {
      continue;
    }
    if (!firstMatch) {
      firstMatch = hit;
    }
    if (hit.cost) {
      return firstMatch === hit
        ? hit
        : { ...firstMatch, cost: { ...hit.cost } };
    }
  }
  return firstMatch;
}

function applyCatalogMetadata(
  model: CustomModelConfig,
  meta: CustomModelConfig | undefined,
  options?: { overwriteCost?: boolean },
): CustomModelConfig {
  if (!meta) {
    return model;
  }
  const shouldApplyCost = Boolean(meta.cost) && (options?.overwriteCost || !model.cost);
  return {
    ...model,
    ...(meta.name && !model.name ? { name: meta.name } : {}),
    ...(meta.reasoning !== undefined && model.reasoning === undefined
      ? { reasoning: meta.reasoning }
      : {}),
    ...(meta.contextWindow !== undefined && model.contextWindow === undefined
      ? { contextWindow: meta.contextWindow }
      : {}),
    ...(meta.maxTokens !== undefined && model.maxTokens === undefined
      ? { maxTokens: meta.maxTokens }
      : {}),
    ...(shouldApplyCost && meta.cost ? { cost: { ...meta.cost } } : {}),
    ...(meta.input && meta.input.length > 0 && !model.input
      ? { input: [...meta.input] }
      : {}),
  };
}

/**
 * Sync model limits, cost, and capability metadata from `models.dev` JSON
 * into `custom-provider-sync.json` (non-secret store) and `<piHome>/run/models-dev-catalog.json`.
 * Degrades gracefully when offline or when `models.dev` returns an HTTP/parse error,
 * returning the existing sync state with `offline: true` and a `warning`.
 */
export async function syncModelsDevMetadata(
  piHome: string,
  options: {
    readonly fetchImpl?: FetchLike;
    readonly url?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ModelsDevSyncResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const url = options.url ?? "https://models.dev/api.json";

  let rawCatalog: unknown;
  let catalogIndex: Map<string, CustomModelConfig>;
  try {
    const response = await fetchFn(url, {
      method: "GET",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      throw new Error(
        `models.dev sync failed (${response.status} ${response.statusText})`,
      );
    }
    rawCatalog = (await response.json()) as unknown;
    catalogIndex = indexModelsDevCatalog(rawCatalog);
    if (catalogIndex.size === 0) {
      throw new Error("models.dev returned an empty or malformed catalog");
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const existingSync = await readCustomProviderSyncFile(piHome);
    return {
      ...existingSync,
      offline: true,
      warning: `models.dev sync unavailable (${detail}); using existing sync state`,
    };
  }

  const syncedAt = Date.now();
  const catalogPath = getModelsDevCatalogPath(piHome);
  const catalogFile: ModelsDevCatalogFile = {
    version: 1,
    syncedAt,
    models: Object.fromEntries(catalogIndex.entries()),
  };
  await writeFileAtomic(
    catalogPath,
    `${JSON.stringify(catalogFile)}\n`,
    0o644,
  );

  const config = await readCustomProvidersConfig(piHome);
  const { syncPath } = getBetterCustomPaths(piHome);

  return withFileLock(
    syncPath,
    async () => {
      const existingSync = await readCustomProviderSyncFile(piHome);
      const nextProviders: Record<string, CustomProviderSyncEntry> = {
        ...existingSync.providers,
      };

      for (const entry of config.providers) {
        const providerId = toCustomProviderId(entry.slug);
        const prevSync = existingSync.providers[providerId];
        const explicitCostIds = new Set(
          entry.models.filter((m) => m.cost !== undefined).map((m) => m.id),
        );
        const mergedCandidates = mergeModelLists(
          entry.models,
          prevSync?.discoveredModels ?? [],
        );

        let matchedCount = 0;
        const enriched: CustomModelConfig[] = mergedCandidates.map((model) => {
          const meta = lookupCatalogMetadata(catalogIndex, model.id);
          if (!meta) {
            return model;
          }
          matchedCount += 1;
          return applyCatalogMetadata(model, meta, {
            overwriteCost: !explicitCostIds.has(model.id),
          });
        });

        nextProviders[providerId] = {
          syncedAt,
          discoveredModels: enriched,
          modelsDevMatchedCount: matchedCount,
        };
      }

      const syncedFile: CustomProviderSyncFile = {
        version: 1,
        providers: nextProviders,
      };
      await writeFileAtomic(
        syncPath,
        `${JSON.stringify(syncedFile, null, 2)}\n`,
        0o644,
      );
      return {
        ...syncedFile,
        offline: false,
      };
    },
    { initialContent: '{\n  "version": 1,\n  "providers": {}\n}\n', mode: 0o644 },
  );
}

function mergeModelLists(
  configured: readonly CustomModelConfig[],
  synced: readonly CustomModelConfig[],
): CustomModelConfig[] {
  const byId = new Map<string, CustomModelConfig>();
  for (const item of synced) {
    byId.set(item.id, item);
  }
  for (const item of configured) {
    const prev = byId.get(item.id);
    byId.set(item.id, prev ? { ...prev, ...stripUndefined(item) } : item);
  }
  return [...byId.values()];
}

function buildBaseModelFields(
  providerId: string,
  baseUrl: string,
  providerHeaders: Readonly<Record<string, string>> | undefined,
  modelCfg: CustomModelConfig<CustomProtocolApi>,
) {
  const mergedHeaders =
    providerHeaders || modelCfg.headers
      ? { ...(providerHeaders ?? {}), ...(modelCfg.headers ?? {}) }
      : undefined;

  return {
    id: modelCfg.id,
    name: modelCfg.name ?? modelCfg.id,
    provider: providerId,
    baseUrl,
    input: modelCfg.input ? [...modelCfg.input] : (["text"] as ("text" | "image")[]),
    cost: modelCfg.cost ?? DEFAULT_COST,
    reasoning: modelCfg.reasoning ?? false,
    ...(modelCfg.thinkingLevelMap
      ? { thinkingLevelMap: modelCfg.thinkingLevelMap }
      : {}),
    contextWindow: modelCfg.contextWindow ?? 128_000,
    maxTokens: modelCfg.maxTokens ?? 8192,
    ...(mergedHeaders ? { headers: mergedHeaders } : {}),
  };
}

function mergeCompat<T extends object>(
  providerCompat: T | undefined,
  modelCompat: T | undefined,
): T | undefined {
  if (!providerCompat && !modelCompat) {
    return undefined;
  }
  return { ...(providerCompat ?? {}), ...(modelCompat ?? {}) } as T;
}

function createCustomProviderAuth(
  piHome: string,
  providerId: string,
  entry: CustomProviderConfig,
): ProviderAuth {
  return {
    apiKey: {
      name: `${entry.name} API key`,
      resolve: async ({ ctx }) => {
        const authMap = await readCustomProvidersAuth(piHome);
        const secret = authMap[providerId];
        const envKey = entry.envVar ? await ctx.env(entry.envVar) : undefined;
        const apiKey = secret?.apiKey ?? envKey;

        if (entry.authMode === "none") {
          return {
            auth: {
              ...(secret?.headers ? { headers: { ...secret.headers } } : {}),
            },
            source: "keyless",
          };
        }

        if (!apiKey && !secret?.headers) {
          return undefined;
        }

        return {
          auth: {
            ...(apiKey ? { apiKey } : {}),
            ...(secret?.headers ? { headers: { ...secret.headers } } : {}),
          },
          source: secret?.apiKey
            ? `custom-providers-auth.json:${providerId}`
            : entry.envVar,
        };
      },
    },
  };
}

function buildBuiltinModelsCatalog(
  models: MutableModels,
): Map<string, CustomModelConfig> {
  const catalog = new Map<string, CustomModelConfig>();
  for (const provider of models.getProviders()) {
    if (provider.id.startsWith("custom.")) {
      continue;
    }
    for (const model of models.getModels(provider.id)) {
      const hasNonZeroCost =
        model.cost.input > 0 ||
        model.cost.output > 0 ||
        model.cost.cacheRead > 0 ||
        model.cost.cacheWrite > 0;
      if (!hasNonZeroCost) {
        continue;
      }
      const entry: CustomModelConfig = {
        id: model.id,
        name: model.name,
        input: [...model.input],
        cost: { ...model.cost },
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
      };
      if (!catalog.has(model.id)) {
        catalog.set(model.id, entry);
      }
      const firstSlash = model.id.indexOf("/");
      if (firstSlash !== -1) {
        const afterFirst = model.id.slice(firstSlash + 1);
        if (afterFirst && !catalog.has(afterFirst)) {
          catalog.set(afterFirst, entry);
        }
      }
      const qualified = `${provider.id}/${model.id}`;
      if (!catalog.has(qualified)) {
        catalog.set(qualified, entry);
      }
    }
  }
  return catalog;
}

function enrichModelsFromCatalogs(
  models: readonly CustomModelConfig[],
  modelsDevCatalog: ReadonlyMap<string, CustomModelConfig>,
  builtinCatalog?: ReadonlyMap<string, CustomModelConfig>,
): CustomModelConfig[] {
  return models.map((model) => {
    let enriched = applyCatalogMetadata(
      model,
      lookupCatalogMetadata(modelsDevCatalog, model.id),
    );
    if (builtinCatalog && builtinCatalog.size > 0) {
      enriched = applyCatalogMetadata(
        enriched,
        lookupCatalogMetadata(builtinCatalog, model.id),
      );
    }
    return enriched;
  });
}

function buildSingleCustomProvider(
  piHome: string,
  entry: CustomProviderConfig,
  syncedModels: readonly CustomModelConfig[],
  modelsDevCatalog: ReadonlyMap<string, CustomModelConfig> = new Map(),
  builtinCatalog?: ReadonlyMap<string, CustomModelConfig>,
): Provider<CustomProtocolApi> {
  const providerId = toCustomProviderId(entry.slug);
  const auth = createCustomProviderAuth(piHome, providerId, entry);
  const mergedModels = enrichModelsFromCatalogs(
    mergeModelLists(entry.models, syncedModels),
    modelsDevCatalog,
    builtinCatalog,
  );

  switch (entry.protocol) {
    case "openai-completions": {
      const models: Model<"openai-completions">[] = mergedModels.map((m) => {
        const typed = m as CustomModelConfig<"openai-completions">;
        const syntheticDefaults = inferSyntheticOpenAICompat(entry.baseUrl, typed);
        const compat = mergeCompat(
          syntheticDefaults,
          mergeCompat(entry.compat, typed.compat),
        );
        return {
          ...buildBaseModelFields(providerId, entry.baseUrl, entry.headers, typed),
          api: "openai-completions",
          ...(compat ? { compat } : {}),
        };
      });
      return createProvider({
        id: providerId,
        name: entry.name,
        baseUrl: entry.baseUrl,
        ...(entry.headers ? { headers: { ...entry.headers } } : {}),
        auth,
        models,
        api: openAICompletionsApi(),
      });
    }
    case "openai-responses": {
      const models: Model<"openai-responses">[] = mergedModels.map((m) => {
        const typed = m as CustomModelConfig<"openai-responses">;
        const compat = mergeCompat(entry.compat, typed.compat);
        return {
          ...buildBaseModelFields(providerId, entry.baseUrl, entry.headers, typed),
          api: "openai-responses",
          ...(compat ? { compat } : {}),
        };
      });
      return createProvider({
        id: providerId,
        name: entry.name,
        baseUrl: entry.baseUrl,
        ...(entry.headers ? { headers: { ...entry.headers } } : {}),
        auth,
        models,
        api: openAIResponsesApi(),
      });
    }
    case "anthropic-messages": {
      const models: Model<"anthropic-messages">[] = mergedModels.map((m) => {
        const typed = m as CustomModelConfig<"anthropic-messages">;
        const compat = mergeCompat(entry.compat, typed.compat);
        return {
          ...buildBaseModelFields(providerId, entry.baseUrl, entry.headers, typed),
          api: "anthropic-messages",
          ...(compat ? { compat } : {}),
        };
      });
      return createProvider({
        id: providerId,
        name: entry.name,
        baseUrl: entry.baseUrl,
        ...(entry.headers ? { headers: { ...entry.headers } } : {}),
        auth,
        models,
        api: anthropicMessagesApi(),
      });
    }
    case "google-generative-ai": {
      const models: Model<"google-generative-ai">[] = mergedModels.map((m) => {
        const typed = m as CustomModelConfig<"google-generative-ai">;
        const compat = mergeCompat(entry.compat, typed.compat);
        return {
          ...buildBaseModelFields(providerId, entry.baseUrl, entry.headers, typed),
          api: "google-generative-ai",
          ...(compat ? { compat } : {}),
        };
      });
      return createProvider({
        id: providerId,
        name: entry.name,
        baseUrl: entry.baseUrl,
        ...(entry.headers ? { headers: { ...entry.headers } } : {}),
        auth,
        models,
        api: googleGenerativeAIApi(),
      });
    }
  }
}

/**
 * Build live `Provider` instances from `custom-providers.json`, `custom-provider-sync.json`,
 * and `custom-providers-auth.json`.
 */
export async function buildCustomProviders(
  piHome: string,
): Promise<readonly Provider<CustomProtocolApi>[]> {
  const [config, sync, modelsDevCatalog] = await Promise.all([
    readCustomProvidersConfig(piHome),
    readCustomProviderSyncFile(piHome),
    readModelsDevCatalogMap(piHome),
  ]);

  return config.providers.map((entry) => {
    const providerId = toCustomProviderId(entry.slug);
    const syncedModels = sync.providers[providerId]?.discoveredModels ?? [];
    return buildSingleCustomProvider(
      piHome,
      entry,
      syncedModels,
      modelsDevCatalog,
    );
  });
}

/**
 * Hot-reload all configured `custom.*` providers into an existing `MutableModels`
 * registry using `models.setProvider(...)` and removing stale `custom.*` providers.
 */
export async function syncCustomProvidersIntoModels(
  models: MutableModels,
  piHome: string,
): Promise<readonly Provider<CustomProtocolApi>[]> {
  const [config, sync, modelsDevCatalog] = await Promise.all([
    readCustomProvidersConfig(piHome),
    readCustomProviderSyncFile(piHome),
    readModelsDevCatalogMap(piHome),
  ]);
  const builtinCatalog = buildBuiltinModelsCatalog(models);
  const customProviders = config.providers.map((entry) => {
    const providerId = toCustomProviderId(entry.slug);
    const syncedModels = sync.providers[providerId]?.discoveredModels ?? [];
    const knownIds = new Set([
      ...entry.models.map((m) => m.id),
      ...syncedModels.map((m) => m.id),
    ]);
    const extraDynamicModels: CustomModelConfig[] = models
      .getModels(providerId)
      .filter((m) => !knownIds.has(m.id))
      .map((m) => ({ id: m.id, name: m.name }));
    return buildSingleCustomProvider(
      piHome,
      entry,
      [...syncedModels, ...extraDynamicModels],
      modelsDevCatalog,
      builtinCatalog,
    );
  });
  const activeCustomIds = new Set(customProviders.map((p) => p.id));

  for (const existing of models.getProviders()) {
    if (existing.id.startsWith("custom.") && !activeCustomIds.has(existing.id)) {
      models.deleteProvider(existing.id);
    }
  }

  for (const provider of customProviders) {
    models.setProvider(provider);
  }

  return customProviders;
}

/**
 * Ensure a specific `modelId` is registered on an already-configured `custom.<slug>`
 * provider in `models`. Used when `--model custom.<slug>/<modelId>` or `/model`
 * targets a model not yet listed in `custom-providers.json`'s static `models` array.
 */
export async function ensureCustomProviderModel(
  models: MutableModels,
  piHome: string,
  providerId: string,
  modelId: string,
): Promise<boolean> {
  if (!providerId.startsWith("custom.") || modelId.trim().length === 0) {
    return false;
  }
  if (models.getModel(providerId, modelId)) {
    return true;
  }

  const [config, sync, modelsDevCatalog] = await Promise.all([
    readCustomProvidersConfig(piHome),
    readCustomProviderSyncFile(piHome),
    readModelsDevCatalogMap(piHome),
  ]);
  const entry = config.providers.find(
    (item) => toCustomProviderId(item.slug) === providerId,
  );
  if (!entry) {
    return false;
  }

  const syncedModels = sync.providers[providerId]?.discoveredModels ?? [];
  const knownIds = new Set([
    ...entry.models.map((m) => m.id),
    ...syncedModels.map((m) => m.id),
  ]);
  const extraExistingModels: CustomModelConfig[] = models
    .getModels(providerId)
    .filter((m) => !knownIds.has(m.id))
    .map((m) => ({ id: m.id, name: m.name }));
  const dynamicModels: CustomModelConfig[] = knownIds.has(modelId)
    ? []
    : [{ id: modelId, name: modelId }];
  const builtinCatalog = buildBuiltinModelsCatalog(models);
  const updatedProvider = buildSingleCustomProvider(
    piHome,
    entry,
    [...syncedModels, ...extraExistingModels, ...dynamicModels],
    modelsDevCatalog,
    builtinCatalog,
  );
  models.setProvider(updatedProvider);
  return true;
}
