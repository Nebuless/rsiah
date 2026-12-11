import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createRegistry,
  loadHarnessManifest,
  NodeExecutionEnv,
  openSqliteHarness,
  pinTier3Digests,
  type ConversationId,
  type Harness,
  type HarsiHostClient,
  type ModelRef,
  type ModelProfileTier,
  type ModelThinkingLevel,
  type MutableModels,
} from "@harsi/core";
import { createMemoryExtension, createMemoryStore } from "@harsi/memory";
import {
  createHarsiModels,
  FileCredentialStore,
  FileModelsStore,
  resolveModelAlias,
  resolveOrRegisterModel,
  selectAvailableDefaultModel,
  syncCustomProvidersIntoModels,
} from "@harsi/providers";
import {
  createReplExtension,
  ensureKernelVenv,
  resolveModelProfile,
} from "@harsi/repl";
import {
  createRolesResolver,
  resolveDefaultAgentsHome,
  resolveRole,
} from "@harsi/roles";
import {
  CanaryMonitor,
  createContinualRsiExtension,
  type MeasuredRsiOptions,
  createHarsiHostClient,
  SimStore,
} from "@harsi/rsi";
import { WorkflowsEngine } from "@harsi/workflows";

export interface LiveHarsiHostOptions {
  readonly piHome?: string;
  readonly workspaceDir?: string;
  readonly agentsHome?: string;
  readonly model?: string;
  readonly role?: string;
  readonly modelProfile?: ModelProfileTier;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly maxTurns?: number;
  readonly noSandbox?: boolean;
  readonly networkAccess?: boolean;
  readonly pythonBin?: string;
  readonly sessionDbPath?: string;
  readonly conversationId?: ConversationId;
  readonly resume?: boolean;
  readonly engramUrl?: string;
  readonly autoInstallVenv?: boolean;
  readonly measuredRsi?: MeasuredRsiOptions;
  readonly onOAuthLogin?: (providerId: string) => Promise<void>;
}

export interface LiveHarsiHostRuntime {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly sessionDbPath: string;
  readonly hostClient: HarsiHostClient;
  readonly conversationId: ConversationId;
  readonly harness: Harness;
  readonly models: MutableModels;
  readonly modelRef: ModelRef;
  readonly role: string;
  readonly dispose: () => Promise<void>;
}

interface SessionMetaFile {
  readonly lastConversationId?: number;
  readonly lastModel?: string;
  readonly lastThinkingLevel?: ModelThinkingLevel;
  readonly updatedAt?: string;
}

async function readSessionMeta(filePath: string): Promise<SessionMetaFile> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    return {
      ...(typeof obj.lastConversationId === "number" &&
      Number.isInteger(obj.lastConversationId) &&
      obj.lastConversationId > 0
        ? { lastConversationId: obj.lastConversationId }
        : {}),
      ...(typeof obj.lastModel === "string" && obj.lastModel.trim().length > 0
        ? { lastModel: obj.lastModel.trim() }
        : {}),
      ...(typeof obj.lastThinkingLevel === "string"
        ? { lastThinkingLevel: obj.lastThinkingLevel as ModelThinkingLevel }
        : {}),
      ...(typeof obj.updatedAt === "string" ? { updatedAt: obj.updatedAt } : {}),
    };
  } catch {
    return {};
  }
}

async function writeSessionMeta(
  filePath: string,
  patch: Partial<SessionMetaFile>,
): Promise<void> {
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    const existing = await readSessionMeta(filePath);
    const next: SessionMetaFile = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(tmpPath, filePath);
  } catch {
    // Preference persistence is best-effort and must never fail session boot.
  }
}

function parseProviderModelString(
  raw: string | undefined,
): ModelRef | undefined {
  if (!raw) {
    return undefined;
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash >= raw.length - 1) {
    return undefined;
  }
  return {
    provider: raw.slice(0, slash),
    modelId: raw.slice(slash + 1),
  };
}

/**
 * Resolve the default Harsi home directory (`--pi-home`, `HARSI_HOME`, `PI_HOME`, or `~/.pi`).
 */
export function resolveDefaultPiHome(explicitPiHome?: string): string {
  if (explicitPiHome && explicitPiHome.trim().length > 0) {
    return path.resolve(explicitPiHome.trim());
  }
  const fromEnv = process.env.HARSI_HOME ?? process.env.PI_HOME;
  if (fromEnv && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv.trim());
  }
  return path.join(os.homedir(), ".pi");
}

/**
 * Derive a deterministic SQLite session database path for a workspace under `<piHome>/sessions/`.
 */
export function resolveWorkspaceSessionDbPath(
  piHome: string,
  workspaceDir: string,
): string {
  const hash = createHash("sha256")
    .update(path.resolve(workspaceDir))
    .digest("hex")
    .slice(0, 16);
  return path.join(path.resolve(piHome), "sessions", `${hash}.sqlite`);
}

function expandManifestAlias(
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
 * Boot a full live Harsi host runtime:
 * 1. Idempotently bootstrap `<piHome>` and pin Tier-3 digests.
 * 2. Initialize credentials, models, and `better-custom-bridge` providers (including dynamic model registration).
 * 3. Ensure Python kernel venv availability.
 * 4. Open SQLite `Harness` with `ReplExtension` (+ `ExtendedCodingTools` / guardrails),
 *    `MemoryExtension`, `RolesResolver`, `WorkflowsEngine`, and `ContinualRsi`.
 * 5. Bind/resume the root conversation and return `{ hostClient, conversationId, harness, dispose }`.
 */
export async function bootLiveHarsiHost(
  options: LiveHarsiHostOptions = {},
): Promise<LiveHarsiHostRuntime> {
  const piHome = resolveDefaultPiHome(options.piHome);
  const workspaceDir = path.resolve(options.workspaceDir ?? process.cwd());
  const agentsHome = resolveDefaultAgentsHome(options.agentsHome);
  const sessionDbPath = options.sessionDbPath
    ? path.resolve(options.sessionDbPath)
    : resolveWorkspaceSessionDbPath(piHome, workspaceDir);

  const bootstrap = await bootstrapHarsiHome(piHome);
  const manifest = await loadHarnessManifest(bootstrap.harnessDir);
  const tier3Pin = await pinTier3Digests(
    bootstrap.harnessDir,
    manifest.rsiGatePaths,
  );

  const credentials = new FileCredentialStore(piHome);
  const modelsStore = new FileModelsStore(piHome);
  const { models } = await createHarsiModels({
    piHome,
    credentials,
    modelsStore,
  });

  const requestedRole = options.role?.trim() || "developer";
  const roleResolution = await resolveRole(requestedRole, {
    piHome,
    repoDir: workspaceDir,
  });

  let fallbackDefaultTarget: string | undefined;
  if (!options.model && !roleResolution.role.model) {
    const selected = await selectAvailableDefaultModel({
      models,
      credentials,
      manifest,
    });
    if (selected.fallbackApplied) {
      fallbackDefaultTarget = selected.target;
    }
  }

  const initialAlias = resolveModelAlias({
    ...(options.model ? { perCallModel: options.model } : {}),
    ...(roleResolution.role.model
      ? { roleFrontmatterModel: roleResolution.role.model }
      : {}),
    ...(!options.model && !roleResolution.role.model && fallbackDefaultTarget
      ? { conversationModel: fallbackDefaultTarget }
      : {}),
    manifest,
    models,
  });

  if (!initialAlias.model) {
    await resolveOrRegisterModel({
      perCallModel: initialAlias.resolvedTarget,
      manifest,
      models,
      piHome,
    });
  }

  const modelRef: ModelRef = {
    provider: initialAlias.providerId,
    modelId: initialAlias.modelId,
  };

  let resolvedPythonBin = options.pythonBin;
  if (!resolvedPythonBin) {
    const venvCheck = await ensureKernelVenv({ piHome, fix: false });
    if (!venvCheck.ok && options.autoInstallVenv !== false) {
      await ensureKernelVenv({ piHome, fix: true }).catch(() => undefined);
    }
    const candidateVenvPython = path.join(piHome, "venv", "bin", "python");
    if (existsSync(candidateVenvPython)) {
      resolvedPythonBin = candidateVenvPython;
    }
  }

  const simStore = new SimStore(piHome);
  const canary = new CanaryMonitor({
    piHome,
    simStore,
    tier3Pin,
  });
  const rsiExt = createContinualRsiExtension({
    piHome,
    workspaceDir,
    simStore,
    canary,
    role: requestedRole,
  });

  const memoryStore = await createMemoryStore({
    piHome,
    ...(options.engramUrl ? { engramUrl: options.engramUrl } : {}),
  });
  const memoryExt = createMemoryExtension({
    store: memoryStore,
    defaultRole: requestedRole,
    defaultModel: modelRef.modelId,
  });

  const repl = createReplExtension({
    piHome,
    workspaceDir,
    manifest,
    modelId: modelRef.modelId,
    ...(options.modelProfile ? { modelProfile: options.modelProfile } : {}),
    role: requestedRole,
    roleBody: roleResolution.role.body,
    readOnly: roleResolution.role.workspaceReadOnly,
    allowedNamespaces: roleResolution.role.allowedNamespaces,
    allowedTools: roleResolution.role.allowedReplTools,
    noSandbox: options.noSandbox ?? false,
    networkAccess: options.networkAccess ?? false,
    ...(manifest.rsiGatePaths
      ? { configuredGatePaths: manifest.rsiGatePaths }
      : {}),
    ...(resolvedPythonBin ? { pythonBin: resolvedPythonBin } : {}),
    namespaceHandlers: {
      ...rsiExt.namespaceHandlers,
    },
  });

  const rolesResolver = createRolesResolver({
    piHome,
    repoDir: workspaceDir,
    agentsHome,
    defaultRole: requestedRole,
    repl,
  });

  const workflows = new WorkflowsEngine({
    piHome,
    repoDir: workspaceDir,
    agentsHome,
    defaultModel: modelRef,
    maxSubagentDepth: manifest.budgets.maxSubagentDepth,
    maxConcurrentAgents: manifest.budgets.maxConcurrentAgents,
    repl,
    roles: rolesResolver,
  });
  rsiExt.registerWorkflows(workflows, options.measuredRsi ? {
    tier3ExpectedPin: tier3Pin,
    ...(manifest.rsiGatePaths ? { tier3ExtraGatePaths: manifest.rsiGatePaths } : {}),
  } : undefined, options.measuredRsi);

  const extensions = [
    repl.extension,
    memoryExt.extension,
    rolesResolver.extension,
    workflows.extension,
    rsiExt.extension,
  ] as const;

  const registry = createRegistry();
  for (const ext of extensions) {
    registry.install(ext);
  }

  await mkdir(path.dirname(sessionDbPath), { recursive: true });
  const { harness } = await openSqliteHarness(
    sessionDbPath,
    {
      models,
      registry,
      env: async (target) =>
        new NodeExecutionEnv({ cwd: target.cwd ?? workspaceDir }),
      settings: {
        extensions: [...extensions],
      },
    },
    BACKGROUND_CONTEXT,
  );

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    await workflows.close().catch(() => undefined);
    await repl.shutdownAll().catch(() => undefined);
    try {
      memoryStore.close();
    } catch {
      // Ignore memory store close failures during teardown
    }
    await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
  };

  try {
    workflows.attachHarness(harness);

    const sessionMetaPath = `${sessionDbPath}.meta.json`;
    const globalPrefsPath = path.join(piHome, "last-prefs.json");
    const [workspaceMeta, globalPrefs] = await Promise.all([
      readSessionMeta(sessionMetaPath),
      readSessionMeta(globalPrefsPath),
    ]);

    let activeConv =
      options.conversationId !== undefined
        ? await harness.conversation(options.conversationId, BACKGROUND_CONTEXT)
        : undefined;

    if (!activeConv && options.resume) {
      if (workspaceMeta.lastConversationId !== undefined) {
        activeConv = await harness.conversation(
          workspaceMeta.lastConversationId as ConversationId,
          BACKGROUND_CONTEXT,
        );
      }
      if (!activeConv) {
        activeConv = await harness.root(BACKGROUND_CONTEXT);
      }
    }

    // Carry over preferred model & thinkingLevel across fresh sessions (while
    // starting a clean transcript) unless explicitly overridden via CLI flags.
    const persistedAgent = activeConv
      ? await activeConv.agent(BACKGROUND_CONTEXT).catch(() => undefined)
      : await harness
          .conversation(1 as ConversationId, BACKGROUND_CONTEXT)
          .then((legacyRoot) => legacyRoot?.agent(BACKGROUND_CONTEXT))
          .catch(() => undefined);

    let effectiveModelRef: ModelRef = modelRef;
    if (!options.model) {
      const preferredModelRef =
        (activeConv && persistedAgent?.model?.provider && persistedAgent.model.modelId
          ? {
              provider: persistedAgent.model.provider,
              modelId: persistedAgent.model.modelId,
            }
          : undefined) ??
        parseProviderModelString(workspaceMeta.lastModel) ??
        parseProviderModelString(globalPrefs.lastModel) ??
        (persistedAgent?.model?.provider && persistedAgent.model.modelId
          ? {
              provider: persistedAgent.model.provider,
              modelId: persistedAgent.model.modelId,
            }
          : undefined);

      if (preferredModelRef) {
        const persistedTarget = `${preferredModelRef.provider}/${preferredModelRef.modelId}`;
        const existing = models.getModel(
          preferredModelRef.provider,
          preferredModelRef.modelId,
        );
        if (!existing) {
          await resolveOrRegisterModel({
            perCallModel: persistedTarget,
            manifest,
            models,
            piHome,
          });
        }
        effectiveModelRef = preferredModelRef;
      }
    }

    const effectiveModelName = `${effectiveModelRef.provider}/${effectiveModelRef.modelId}`;
    const resolvedEffectiveModel = models.getModel(
      effectiveModelRef.provider,
      effectiveModelRef.modelId,
    );
    const effectiveModelProfile = options.modelProfile ?? resolveModelProfile(
      resolvedEffectiveModel ?? effectiveModelRef.modelId,
      manifest,
    ).profile;
    const effectiveThinkingLevel =
      options.thinkingLevel ??
      (activeConv ? persistedAgent?.thinkingLevel : undefined) ??
      workspaceMeta.lastThinkingLevel ??
      globalPrefs.lastThinkingLevel ??
      persistedAgent?.thinkingLevel;

    if (!activeConv) {
      // Fresh session by default: create a brand-new ownerless conversation so
      // prior transcripts stay archived for `-r` / `harsi replay`, while memory
      // (Engram/FTS5 + STANDING.md + harness RSI) carries over.
      activeConv = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: effectiveModelRef,
            cwd: workspaceDir,
            modelTools: [repl.replExecTool, repl.bashTool],
            ...(effectiveThinkingLevel
              ? { thinkingLevel: effectiveThinkingLevel }
              : {}),
            ...(options.maxTurns !== undefined
              ? { maxTurns: options.maxTurns }
              : {}),
          },
        },
        BACKGROUND_CONTEXT,
      );
    } else {
      await activeConv.configure(
        {
          model: effectiveModelRef,
          cwd: workspaceDir,
          modelTools: [repl.replExecTool, repl.bashTool],
          ...(effectiveThinkingLevel
            ? { thinkingLevel: effectiveThinkingLevel }
            : {}),
          ...(options.maxTurns !== undefined
            ? { maxTurns: options.maxTurns }
            : {}),
        },
        BACKGROUND_CONTEXT,
      );
    }

    await rolesResolver.setActiveRole(activeConv.id, requestedRole);
    await Promise.all([
      writeSessionMeta(sessionMetaPath, {
        lastConversationId: Number(activeConv.id),
        lastModel: effectiveModelName,
        ...(effectiveThinkingLevel
          ? { lastThinkingLevel: effectiveThinkingLevel }
          : {}),
      }),
      writeSessionMeta(globalPrefsPath, {
        lastModel: effectiveModelName,
        ...(effectiveThinkingLevel
          ? { lastThinkingLevel: effectiveThinkingLevel }
          : {}),
      }),
    ]);

    const rawHostClient = createHarsiHostClient({
      piHome,
      workspaceDir,
      agentsHome,
      harness,
      roles: rolesResolver,
      workflows,
      simStore,
      canary,
      activeConversationId: activeConv.id,
      listSessionIds: async () => {
        const db = new DatabaseSync(sessionDbPath, { readOnly: true });
        try {
          return db.prepare("SELECT id FROM conversations WHERE owner_conversation_id IS NULL AND owner_task_id IS NULL ORDER BY id DESC").all().map((row) => Number(row.id) as ConversationId);
        } finally { db.close(); }
      },
      onActiveConversationChanged: async (id) => {
        await writeSessionMeta(sessionMetaPath, { lastConversationId: Number(id) });
      },
      initialModel: effectiveModelName,
      initialModelProfile: effectiveModelProfile,
      ...(effectiveThinkingLevel
        ? { initialThinkingLevel: effectiveThinkingLevel }
        : {}),
      initialHarnessSha: bootstrap.seedCommitSha,
      noSandbox: options.noSandbox ?? false,
      onCustomProvidersUpdated: async () => {
        await syncCustomProvidersIntoModels(models, piHome);
      },
      onSwitchModel: async (nextTarget) => {
        const expanded = expandManifestAlias(nextTarget, manifest.aliases);
        await resolveOrRegisterModel({
          perCallModel: expanded,
          manifest,
          models,
          piHome,
        });
      },
      ...(options.onOAuthLogin ? { onOAuthLogin: options.onOAuthLogin } : {}),
    });

    const hostClient: HarsiHostClient = {
      ...rawHostClient,
      switchModel: async (modelId: string) => {
        await rawHostClient.switchModel(modelId);
        const expanded = expandManifestAlias(modelId, manifest.aliases);
        await Promise.all([
          writeSessionMeta(sessionMetaPath, { lastModel: expanded }),
          writeSessionMeta(globalPrefsPath, { lastModel: expanded }),
        ]);
      },
      ...(rawHostClient.setThinkingLevel
        ? {
            setThinkingLevel: async (level: ModelThinkingLevel) => {
              await rawHostClient.setThinkingLevel!(level);
              await Promise.all([
                writeSessionMeta(sessionMetaPath, { lastThinkingLevel: level }),
                writeSessionMeta(globalPrefsPath, { lastThinkingLevel: level }),
              ]);
            },
          }
        : {}),
    };

    return {
      piHome,
      workspaceDir,
      sessionDbPath,
      hostClient,
      conversationId: activeConv.id,
      harness,
      models,
      modelRef: effectiveModelRef,
      role: requestedRole,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
