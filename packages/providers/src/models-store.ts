import { existsSync } from "node:fs";
import path from "node:path";
import {
  amazonBedrockProvider,
  anthropicProvider,
  type AnyModel,
  type Api,
  type AuthContext,
  createModels,
  defaultProviderAuthContext,
  githubCopilotProvider,
  googleProvider,
  googleVertexProvider,
  type HarnessManifest,
  type Model,
  type Models,
  type ModelsStore,
  type ModelsStoreEntry,
  type ModelsStoreOperationOptions,
  type MutableModels,
  openaiCodexProvider,
  openaiProvider,
  openrouterProvider,
} from "@harsi/core";
import {
  readJsonFileOrDefault,
  withFileLock,
  writeFileAtomic,
} from "./atomic-fs.js";
import {
  ensureCustomProviderModel,
  readCustomProvidersAuth,
  readCustomProvidersConfig,
  syncCustomProvidersIntoModels,
  toCustomProviderId,
} from "./better-custom-bridge.js";
import {
  FileCredentialStore,
  inspectBuiltinProviderCredentials,
} from "./credential-store.js";
import {
  createBuiltinSyntheticProvider,
  OPENROUTER_BASE_URL,
  OPENROUTER_MODELS_ENDPOINT,
  OPENROUTER_ROUTING_SUFFIXES,
  parseDiscoveredModelItem,
  SYNTHETIC_MODELS_ENDPOINT,
  toSyntheticModelDescriptor,
} from "./synthetic-compat.js";
import type { CustomModelConfig, FetchLike } from "./better-custom-bridge.js";
import { createProvider, openAICompletionsApi } from "@harsi/core";

export type ModelsCacheRecord = Record<string, ModelsStoreEntry>;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("ModelsStore operation aborted");
  }
}

/**
 * File-backed `@earendil-works/pi-ai` `ModelsStore` persisted atomically at
 * `<piHome>/run/models-cache.json`.
 */
export class FileModelsStore implements ModelsStore {
  readonly filePath: string;

  constructor(piHome: string) {
    this.filePath = path.join(path.resolve(piHome), "run", "models-cache.json");
  }

  async read(
    providerId: string,
    options?: ModelsStoreOperationOptions,
  ): Promise<ModelsStoreEntry | undefined> {
    throwIfAborted(options?.signal);
    if (!existsSync(this.filePath)) {
      return undefined;
    }
    return withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await readJsonFileOrDefault<ModelsCacheRecord>(
          this.filePath,
          {},
        );
        return all[providerId];
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  async write(
    providerId: string,
    entry: ModelsStoreEntry,
    options?: ModelsStoreOperationOptions,
  ): Promise<void> {
    throwIfAborted(options?.signal);
    await withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await readJsonFileOrDefault<ModelsCacheRecord>(
          this.filePath,
          {},
        );
        const updated: ModelsCacheRecord = {
          ...all,
          [providerId]: entry,
        };
        await writeFileAtomic(
          this.filePath,
          `${JSON.stringify(updated, null, 2)}\n`,
          0o600,
        );
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  async delete(
    providerId: string,
    options?: ModelsStoreOperationOptions,
  ): Promise<void> {
    throwIfAborted(options?.signal);
    await withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await readJsonFileOrDefault<ModelsCacheRecord>(
          this.filePath,
          {},
        );
        if (!Object.prototype.hasOwnProperty.call(all, providerId)) {
          return;
        }
        const updated: ModelsCacheRecord = {};
        for (const [k, v] of Object.entries(all)) {
          if (k !== providerId) {
            updated[k] = v;
          }
        }
        await writeFileAtomic(
          this.filePath,
          `${JSON.stringify(updated, null, 2)}\n`,
          0o600,
        );
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }
}

export interface CreateHarsiModelsOptions {
  readonly piHome: string;
  readonly credentials?: FileCredentialStore;
  readonly modelsStore?: ModelsStore;
  readonly authContext?: AuthContext;
  readonly includeBuiltinProviders?: boolean;
}

/**
 * Create a `MutableModels` registry wired with `FileCredentialStore`, `FileModelsStore`,
 * all built-in `@earendil-works/pi-ai` providers, and `custom.*` providers from `better-custom-bridge`.
 */
export async function createHarsiModels(
  options: CreateHarsiModelsOptions,
): Promise<{
  readonly models: MutableModels;
  readonly credentials: FileCredentialStore;
  readonly modelsStore: ModelsStore;
}> {
  const credentials =
    options.credentials ?? new FileCredentialStore(options.piHome);
  const modelsStore =
    options.modelsStore ?? new FileModelsStore(options.piHome);
  const authContext = options.authContext ?? defaultProviderAuthContext();

  const models = createModels({
    credentials,
    modelsStore,
    authContext,
  });

  if (options.includeBuiltinProviders !== false) {
    models.setProvider(anthropicProvider());
    models.setProvider(openaiProvider());
    models.setProvider(openaiCodexProvider());
    models.setProvider(githubCopilotProvider());
    models.setProvider(openrouterProvider());
    models.setProvider(googleProvider());
    models.setProvider(googleVertexProvider());
    models.setProvider(amazonBedrockProvider());
    const cachedSynthetic = await modelsStore.read("synthetic").catch(() => undefined);
    const cachedSyntheticConfigs: CustomModelConfig[] = (cachedSynthetic?.models ?? [])
      .filter((m): m is Model<"openai-completions"> => m.api === "openai-completions")
      .map((m) => ({
        id: m.id,
        name: m.name,
        input: m.input,
        cost: m.cost,
        reasoning: m.reasoning,
        ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
      }));
    models.setProvider(
      createBuiltinSyntheticProvider(async () => {
        const cred = await credentials.read("synthetic");
        if (cred?.type === "api_key" && cred.key) {
          return cred.key;
        }
        const customAuth = await readCustomProvidersAuth(options.piHome);
        return customAuth["custom.synthetic"]?.apiKey;
      }, cachedSyntheticConfigs),
    );
  }

  await syncCustomProvidersIntoModels(models, options.piHome);

  return {
    models,
    credentials,
    modelsStore,
  };
}

export type ModelResolutionSource =
  | "perCall"
  | "roleFrontmatter"
  | "conversation"
  | "defaultModel";

export interface ResolveModelAliasOptions {
  readonly perCallModel?: string;
  readonly roleFrontmatterModel?: string;
  readonly conversationModel?: string;
  readonly manifest: HarnessManifest;
  readonly models?: Models;
}

export interface ResolvedModelRef {
  readonly requested: string;
  readonly resolvedTarget: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly source: ModelResolutionSource;
  readonly model?: Model<Api>;
  readonly anyModel?: AnyModel;
}

function expandModelAlias(
  target: string,
  aliases: Readonly<Record<string, string>>,
): string {
  let current = target.trim();
  const visited = new Set<string>();
  while (
    Object.prototype.hasOwnProperty.call(aliases, current) &&
    !visited.has(current)
  ) {
    visited.add(current);
    const next = aliases[current];
    if (!next) {
      break;
    }
    current = next.trim();
  }
  return current;
}

/**
 * Resolve effective `<providerId>/<modelId>` using strict precedence:
 * `perCall -> roleFrontmatter -> conversation -> manifest.defaultModel`,
 * expanding aliases defined in `manifest.aliases`.
 */
export function resolveModelAlias(
  options: ResolveModelAliasOptions,
): ResolvedModelRef {
  let requested: string;
  let source: ModelResolutionSource;

  if (options.perCallModel && options.perCallModel.trim().length > 0) {
    requested = options.perCallModel.trim();
    source = "perCall";
  } else if (
    options.roleFrontmatterModel &&
    options.roleFrontmatterModel.trim().length > 0
  ) {
    requested = options.roleFrontmatterModel.trim();
    source = "roleFrontmatter";
  } else if (
    options.conversationModel &&
    options.conversationModel.trim().length > 0
  ) {
    requested = options.conversationModel.trim();
    source = "conversation";
  } else {
    requested = options.manifest.defaultModel.trim();
    source = "defaultModel";
  }

  const resolvedTarget = expandModelAlias(
    requested,
    options.manifest.aliases,
  );
  const slashIndex = resolvedTarget.indexOf("/");
  if (slashIndex <= 0 || slashIndex === resolvedTarget.length - 1) {
    throw new Error(
      `Invalid resolved model identifier '${resolvedTarget}' (from '${requested}'): expected '<provider>/<modelId>'`,
    );
  }

  const providerId = resolvedTarget.slice(0, slashIndex);
  const modelId = resolvedTarget.slice(slashIndex + 1);
  const model = options.models?.getModel(providerId, modelId);

  return {
    requested,
    resolvedTarget,
    providerId,
    modelId,
    source,
    ...(model ? { model, anyModel: model } : {}),
  };
}

/**
 * Resolve a model reference via `resolveModelAlias`, and if it points to a
 * configured `custom.<slug>/<modelId>` provider whose static `models` list does
 * not yet contain `<modelId>`, dynamically register that model descriptor on
 * the `custom.<slug>` provider and re-resolve.
 */
function stripOpenRouterRoutingSuffix(modelId: string): string {
  for (const suffix of OPENROUTER_ROUTING_SUFFIXES) {
    if (modelId.endsWith(suffix) && modelId.length > suffix.length) {
      return modelId.slice(0, -suffix.length);
    }
  }
  return modelId;
}

function ensureBuiltinDynamicModel(
  models: MutableModels,
  providerId: string,
  modelId: string,
): boolean {
  if (providerId !== "openrouter" && providerId !== "synthetic") {
    return false;
  }
  const provider = models.getProvider(providerId);
  if (!provider) {
    return false;
  }
  const existingModels = models.getModels(providerId);
  if (existingModels.some((m) => m.id === modelId)) {
    return true;
  }

  if (providerId === "synthetic") {
    const extraModel = toSyntheticModelDescriptor({ id: modelId, name: modelId });
    models.setProvider(
      createProvider({
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        ...(provider.headers ? { headers: provider.headers } : {}),
        auth: provider.auth,
        models: [...existingModels, extraModel] as Model<"openai-completions">[],
        api: openAICompletionsApi(),
      }),
    );
    return true;
  }

  // OpenRouter dynamic model / routing suffix (:nitro, :floor, :free, :exacto, :online)
  const baseId = stripOpenRouterRoutingSuffix(modelId);
  const baseModel = existingModels.find((m) => m.id === baseId);
  const dynamicModel: Model<"openai-completions"> = baseModel
    ? {
        ...(baseModel as Model<"openai-completions">),
        id: modelId,
        name: baseModel.id === modelId ? baseModel.name : `${baseModel.name} (${modelId.slice(baseId.length)})`,
        api: "openai-completions",
        provider: "openrouter",
      }
    : {
        id: modelId,
        name: modelId,
        api: "openai-completions",
        provider: "openrouter",
        baseUrl: provider.baseUrl ?? OPENROUTER_BASE_URL,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 16_384,
      };
  models.setProvider(
    createProvider({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl ?? OPENROUTER_BASE_URL,
      ...(provider.headers ? { headers: provider.headers } : {}),
      auth: provider.auth,
      models: [...existingModels, dynamicModel] as Model<"openai-completions">[],
      api: openAICompletionsApi(),
    }),
  );
  return true;
}

export async function resolveOrRegisterModel(
  options: ResolveModelAliasOptions & {
    readonly models: MutableModels;
    readonly piHome: string;
  },
): Promise<ResolvedModelRef> {
  const initial = resolveModelAlias(options);
  if (initial.model) {
    return initial;
  }
  if (initial.providerId.startsWith("custom.")) {
    const registered = await ensureCustomProviderModel(
      options.models,
      options.piHome,
      initial.providerId,
      initial.modelId,
    );
    if (registered) {
      return resolveModelAlias(options);
    }
  } else if (
    initial.providerId === "openrouter" ||
    initial.providerId === "synthetic"
  ) {
    const registered = ensureBuiltinDynamicModel(
      options.models,
      initial.providerId,
      initial.modelId,
    );
    if (registered) {
      return resolveModelAlias(options);
    }
  }
  return initial;
}

export interface SyncBuiltinProviderResult {
  readonly providerId: "synthetic" | "openrouter";
  readonly modelCount: number;
  readonly syncedAt: number;
}

/**
 * Fetch live models from Synthetic (`/openai/v1/models`) or OpenRouter (`/api/v1/models`)
 * and persist them to `FileModelsStore` (`<piHome>/run/models-cache.json`).
 */
export async function syncBuiltinProviderModels(
  piHome: string,
  providerId: "synthetic" | "openrouter",
  options: {
    readonly fetchImpl?: FetchLike;
    readonly signal?: AbortSignal;
    readonly credentials?: FileCredentialStore;
    readonly modelsStore?: ModelsStore;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<SyncBuiltinProviderResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const credentials = options.credentials ?? new FileCredentialStore(piHome);
  const modelsStore = options.modelsStore ?? new FileModelsStore(piHome);
  const env = options.env ?? process.env;

  const endpoint =
    providerId === "synthetic"
      ? SYNTHETIC_MODELS_ENDPOINT
      : OPENROUTER_MODELS_ENDPOINT;

  const headers: Record<string, string> = {};
  const storedCred = await credentials.read(providerId).catch(() => undefined);
  const envKey =
    providerId === "synthetic" ? env.SYNTHETIC_API_KEY : env.OPENROUTER_API_KEY;
  const apiKey =
    (storedCred?.type === "api_key" ? storedCred.key : undefined) ?? envKey;
  if (apiKey) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }

  const response = await fetchFn(endpoint, {
    method: "GET",
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(
      `Model sync failed for ${providerId} (${response.status} ${response.statusText})`,
    );
  }
  const payload = (await response.json()) as { readonly data?: readonly unknown[] };
  const rawList = Array.isArray(payload?.data) ? payload.data : [];

  const descriptors: Model<"openai-completions">[] = [];
  for (const item of rawList) {
    const parsed = parseDiscoveredModelItem(item);
    if (!parsed) {
      continue;
    }
    const m = parsed.model;
    if (providerId === "synthetic") {
      descriptors.push(toSyntheticModelDescriptor(m));
    } else {
      descriptors.push({
        id: m.id,
        name: m.name ?? m.id,
        api: "openai-completions",
        provider: "openrouter",
        baseUrl: OPENROUTER_BASE_URL,
        input: m.input ? [...m.input] : ["text"],
        cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: m.reasoning ?? false,
        ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
        contextWindow: m.contextWindow ?? 128_000,
        maxTokens: m.maxTokens ?? 16_384,
      });
    }
  }

  const syncedAt = Date.now();
  await modelsStore.write(providerId, {
    models: descriptors,
    updatedAt: syncedAt,
  } as ModelsStoreEntry);

  return {
    providerId,
    modelCount: descriptors.length,
    syncedAt,
  };
}

const PROVIDER_FALLBACK_DEFAULTS: readonly {
  readonly providerId: "anthropic" | "openai" | "google" | "synthetic" | "openrouter";
  readonly preferredModels: readonly string[];
}[] = [
  {
    providerId: "anthropic",
    preferredModels: ["claude-sonnet-4-5", "claude-sonnet-4-0"],
  },
  {
    providerId: "openai",
    preferredModels: ["gpt-5", "gpt-4.1", "gpt-4o"],
  },
  {
    providerId: "google",
    preferredModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    providerId: "synthetic",
    preferredModels: ["syn:large:text", "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017"],
  },
  {
    providerId: "openrouter",
    preferredModels: ["anthropic/claude-sonnet-4.5", "openai/gpt-5"],
  },
];

/**
 * Choose an available default `<provider>/<modelId>` when the manifest default
 * provider has no credentials configured. Returns `manifest.defaultModel` if its
 * provider is already configured or if no built-in provider has credentials.
 */
async function findReadyCustomProviderIds(
  models: Models,
  env: Readonly<Record<string, string | undefined>>,
  piHome?: string,
): Promise<string[]> {
  if (!piHome) {
    return models
      .getProviders()
      .filter((p) => p.id.startsWith("custom.") && models.getModels(p.id).length > 0)
      .map((p) => p.id);
  }
  let providers: readonly { slug: string; authMode?: string; envVar?: string }[] = [];
  let customAuth: Record<string, { apiKey?: string }> = {};
  try {
    const cfg = await readCustomProvidersConfig(piHome);
    providers = cfg.providers;
  } catch {
    providers = [];
  }
  try {
    customAuth = (await readCustomProvidersAuth(piHome)) as Record<string, { apiKey?: string }>;
  } catch {
    customAuth = {};
  }
  const ready: string[] = [];
  for (const entry of providers) {
    const pid = toCustomProviderId(entry.slug);
    const hasSecret = Boolean(customAuth[pid]?.apiKey);
    const hasEnv = Boolean(entry.envVar && env[entry.envVar]?.trim());
    if (entry.authMode === "none" || hasSecret || hasEnv) {
      ready.push(pid);
    }
  }
  return ready;
}

export async function selectAvailableDefaultModel(options: {
  readonly models: Models;
  readonly credentials: Pick<FileCredentialStore, "list">;
  readonly manifest: HarnessManifest;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly piHome?: string;
}): Promise<{
  readonly target: string;
  readonly fallbackApplied: boolean;
  readonly configuredProviders: readonly string[];
}> {
  const env = options.env ?? process.env;
  const statuses = await inspectBuiltinProviderCredentials(
    options.credentials,
    env,
  );
  const configuredSet = new Set(
    statuses.filter((s) => s.configured).map((s) => s.providerId as string),
  );
  const readyCustomIds = await findReadyCustomProviderIds(
    options.models,
    env,
    options.piHome,
  );

  const configuredProviders = [...configuredSet, ...readyCustomIds];

  const resolvedDefault = resolveModelAlias({
    manifest: options.manifest,
    models: options.models,
  });
  if (
    configuredSet.has(resolvedDefault.providerId) ||
    readyCustomIds.includes(resolvedDefault.providerId) ||
    configuredProviders.length === 0
  ) {
    return {
      target: resolvedDefault.resolvedTarget,
      fallbackApplied: false,
      configuredProviders,
    };
  }

  for (const candidate of PROVIDER_FALLBACK_DEFAULTS) {
    if (!configuredSet.has(candidate.providerId)) {
      continue;
    }
    const available = options.models.getModels(candidate.providerId);
    for (const pref of candidate.preferredModels) {
      if (available.some((m) => m.id === pref)) {
        return {
          target: `${candidate.providerId}/${pref}`,
          fallbackApplied: true,
          configuredProviders,
        };
      }
    }
    const firstBuiltin = available[0];
    if (firstBuiltin) {
      return {
        target: `${candidate.providerId}/${firstBuiltin.id}`,
        fallbackApplied: true,
        configuredProviders,
      };
    }
  }

  for (const customProviderId of readyCustomIds) {
    const firstCustom = options.models.getModels(customProviderId)[0];
    if (firstCustom) {
      return {
        target: `${customProviderId}/${firstCustom.id}`,
        fallbackApplied: true,
        configuredProviders,
      };
    }
  }

  return {
    target: resolvedDefault.resolvedTarget,
    fallbackApplied: false,
    configuredProviders,
  };
}
