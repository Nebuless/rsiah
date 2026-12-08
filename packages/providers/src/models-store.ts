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
  syncCustomProvidersIntoModels,
} from "./better-custom-bridge.js";
import { FileCredentialStore } from "./credential-store.js";
import { createBuiltinSyntheticProvider } from "./synthetic-compat.js";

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
    models.setProvider(
      createBuiltinSyntheticProvider(async () => {
        const cred = await credentials.read("synthetic");
        if (cred?.type === "api_key" && cred.key) {
          return cred.key;
        }
        const customAuth = await readCustomProvidersAuth(options.piHome);
        return customAuth["custom.synthetic"]?.apiKey;
      }),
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
  }
  return initial;
}
