import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly noSandbox?: boolean;
  readonly networkAccess?: boolean;
  readonly pythonBin?: string;
  readonly sessionDbPath?: string;
  readonly conversationId?: ConversationId;
  readonly engramUrl?: string;
  readonly autoInstallVenv?: boolean;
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

  const initialAlias = resolveModelAlias({
    ...(options.model ? { perCallModel: options.model } : {}),
    ...(roleResolution.role.model
      ? { roleFrontmatterModel: roleResolution.role.model }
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
  const initialModelName = `${modelRef.provider}/${modelRef.modelId}`;
  const modelProfile = resolveModelProfile(modelRef.modelId, manifest).profile;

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
    repl,
    roles: rolesResolver,
  });
  rsiExt.registerWorkflows(workflows);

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

    const requestedConv =
      options.conversationId !== undefined
        ? await harness.conversation(options.conversationId, BACKGROUND_CONTEXT)
        : undefined;
    const rootConv = requestedConv ?? (await harness.root(BACKGROUND_CONTEXT));

    // Preserve persisted model & thinkingLevel from the workspace session unless
    // explicitly overridden via CLI flags (prevents clobbering a user's chosen
    // custom model back to the manifest default on restart).
    const persistedAgent = await rootConv
      .agent(BACKGROUND_CONTEXT)
      .catch(() => undefined);

    let effectiveModelRef: ModelRef = modelRef;
    if (
      !options.model &&
      persistedAgent?.model?.provider &&
      persistedAgent.model.modelId
    ) {
      const persistedTarget = `${persistedAgent.model.provider}/${persistedAgent.model.modelId}`;
      const existing = models.getModel(
        persistedAgent.model.provider,
        persistedAgent.model.modelId,
      );
      if (!existing) {
        await resolveOrRegisterModel({
          perCallModel: persistedTarget,
          manifest,
          models,
          piHome,
        });
      }
      effectiveModelRef = {
        provider: persistedAgent.model.provider,
        modelId: persistedAgent.model.modelId,
      };
    }

    const effectiveModelName = `${effectiveModelRef.provider}/${effectiveModelRef.modelId}`;
    const effectiveModelProfile = resolveModelProfile(
      effectiveModelRef.modelId,
      manifest,
    ).profile;
    const effectiveThinkingLevel =
      options.thinkingLevel ?? persistedAgent?.thinkingLevel;

    await rootConv.configure(
      {
        model: effectiveModelRef,
        cwd: workspaceDir,
        modelTools: [repl.replExecTool],
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      },
      BACKGROUND_CONTEXT,
    );
    await rolesResolver.setActiveRole(rootConv.id, requestedRole);

    const hostClient = createHarsiHostClient({
      piHome,
      workspaceDir,
      agentsHome,
      harness,
      roles: rolesResolver,
      workflows,
      simStore,
      canary,
      activeConversationId: rootConv.id,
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

    return {
      piHome,
      workspaceDir,
      sessionDbPath,
      hostClient,
      conversationId: rootConv.id,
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
