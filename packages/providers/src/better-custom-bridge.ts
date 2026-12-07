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
} from "@harsi/core";
import {
  readJsonFileOrDefault,
  withFileLock,
  writeFileAtomic,
} from "./atomic-fs.js";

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
    if (entry.protocol === "anthropic-messages" || entry.authMode === "x-api-key") {
      headers["x-api-key"] = apiKey;
    } else {
      headers["authorization"] = `Bearer ${apiKey}`;
    }
  }
  return headers;
}

function extractDiscoveredIds(payload: unknown): string[] {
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

  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      ids.push(item);
      continue;
    }
    if (typeof item === "object" && item !== null) {
      const record = item as { readonly id?: unknown; readonly name?: unknown };
      if (typeof record.id === "string" && record.id.length > 0) {
        ids.push(record.id);
      } else if (typeof record.name === "string" && record.name.length > 0) {
        ids.push(record.name.replace(/^models\//, ""));
      }
    }
  }
  return ids;
}

/**
 * Discover models from `<baseUrl>/models` (or `entry.modelsEndpoint`) using
 * non-secret config + secret credentials, writing discovered metadata ONLY to
 * `custom-provider-sync.json` (never writing secrets).
 */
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
  const ids = extractDiscoveredIds(payload);
  const discoveredModels: CustomModelConfig[] = ids.map((id) => ({
    id,
    name: id,
  }));

  const { syncPath } = getBetterCustomPaths(piHome);
  await withFileLock(
    syncPath,
    async () => {
      const existingSync = await readCustomProviderSyncFile(piHome);
      const prev = existingSync.providers[providerId];
      const nextEntry: CustomProviderSyncEntry = {
        syncedAt: Date.now(),
        discoveredModels,
        modelsDevMatchedCount: prev?.modelsDevMatchedCount ?? 0,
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
    },
    { initialContent: '{\n  "version": 1,\n  "providers": {}\n}\n', mode: 0o644 },
  );

  return discoveredModels;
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
  };
  readonly modalities?: {
    readonly input?: readonly string[];
  };
}

interface ModelsDevProviderEntry {
  readonly models?: Readonly<Record<string, ModelsDevModelEntry>>;
}

function indexModelsDevCatalog(
  rawCatalog: unknown,
): Map<string, ModelsDevModelEntry> {
  const index = new Map<string, ModelsDevModelEntry>();
  if (typeof rawCatalog !== "object" || rawCatalog === null) {
    return index;
  }
  for (const providerBlock of Object.values(
    rawCatalog as Readonly<Record<string, ModelsDevProviderEntry>>,
  )) {
    if (!providerBlock || typeof providerBlock.models !== "object") {
      continue;
    }
    for (const [modelId, meta] of Object.entries(providerBlock.models)) {
      index.set(modelId, meta);
      const slashIdx = modelId.indexOf("/");
      if (slashIdx !== -1) {
        const shortId = modelId.slice(slashIdx + 1);
        if (!index.has(shortId)) {
          index.set(shortId, meta);
        }
      }
    }
  }
  return index;
}

/**
 * Sync model limits, cost, and capability metadata from `models.dev` JSON
 * into `custom-provider-sync.json` (non-secret store).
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
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const existingSync = await readCustomProviderSyncFile(piHome);
    return {
      ...existingSync,
      offline: true,
      warning: `models.dev sync unavailable (${detail}); using existing sync state`,
    };
  }

  const catalogIndex = indexModelsDevCatalog(rawCatalog);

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
        const mergedCandidates = mergeModelLists(
          entry.models,
          prevSync?.discoveredModels ?? [],
        );

        let matchedCount = 0;
        const enriched: CustomModelConfig[] = mergedCandidates.map((model) => {
          const meta = catalogIndex.get(model.id);
          if (!meta) {
            return model;
          }
          matchedCount += 1;
          const modalities: ModelInputModality[] = [];
          if (meta.modalities?.input?.includes("text") ?? true) {
            modalities.push("text");
          }
          if (meta.modalities?.input?.includes("image")) {
            modalities.push("image");
          }

          return {
            ...model,
            ...(meta.name && !model.name ? { name: meta.name } : {}),
            ...(meta.reasoning !== undefined && model.reasoning === undefined
              ? { reasoning: meta.reasoning }
              : {}),
            ...(meta.limit?.context !== undefined &&
            model.contextWindow === undefined
              ? { contextWindow: meta.limit.context }
              : {}),
            ...(meta.limit?.output !== undefined && model.maxTokens === undefined
              ? { maxTokens: meta.limit.output }
              : {}),
            ...(meta.cost && !model.cost
              ? {
                  cost: {
                    input: meta.cost.input ?? 0,
                    output: meta.cost.output ?? 0,
                    cacheRead: meta.cost.cache_read ?? 0,
                    cacheWrite: meta.cost.cache_write ?? 0,
                  },
                }
              : {}),
            ...(modalities.length > 0 && !model.input
              ? { input: modalities }
              : {}),
          };
        });

        nextProviders[providerId] = {
          syncedAt: Date.now(),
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
    byId.set(item.id, prev ? { ...prev, ...item } : item);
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

function buildSingleCustomProvider(
  piHome: string,
  entry: CustomProviderConfig,
  syncedModels: readonly CustomModelConfig[],
): Provider<CustomProtocolApi> {
  const providerId = toCustomProviderId(entry.slug);
  const auth = createCustomProviderAuth(piHome, providerId, entry);
  const mergedModels = mergeModelLists(entry.models, syncedModels);

  switch (entry.protocol) {
    case "openai-completions": {
      const models: Model<"openai-completions">[] = mergedModels.map((m) => {
        const typed = m as CustomModelConfig<"openai-completions">;
        const compat = mergeCompat(entry.compat, typed.compat);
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
  const [config, sync] = await Promise.all([
    readCustomProvidersConfig(piHome),
    readCustomProviderSyncFile(piHome),
  ]);

  return config.providers.map((entry) => {
    const providerId = toCustomProviderId(entry.slug);
    const syncedModels = sync.providers[providerId]?.discoveredModels ?? [];
    return buildSingleCustomProvider(piHome, entry, syncedModels);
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
  const customProviders = await buildCustomProviders(piHome);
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

  const [config, sync] = await Promise.all([
    readCustomProvidersConfig(piHome),
    readCustomProviderSyncFile(piHome),
  ]);
  const entry = config.providers.find(
    (item) => toCustomProviderId(item.slug) === providerId,
  );
  if (!entry) {
    return false;
  }

  const syncedModels = sync.providers[providerId]?.discoveredModels ?? [];
  const existingModels: CustomModelConfig[] = models
    .getModels(providerId)
    .map((m) => ({
    id: m.id,
    name: m.name,
    input: m.input,
    cost: m.cost,
    reasoning: m.reasoning,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));
  const dynamicModel: CustomModelConfig = {
    id: modelId,
    name: modelId,
  };
  const updatedProvider = buildSingleCustomProvider(piHome, entry, [
    ...syncedModels,
    ...existingModels,
    dynamicModel,
  ]);
  models.setProvider(updatedProvider);
  return true;
}
