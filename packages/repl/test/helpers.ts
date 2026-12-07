import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxProvider,
  Harness,
  MemoryStorage,
  NodeExecutionEnv,
  type Context,
  type FauxModelDefinition,
  type FauxProviderHandle,
  type Harness as HarnessType,
} from "@harsi/core";
import {
  createReplExtension,
  ensureKernelVenv,
  type ReplExtensionController,
  type ReplExtensionOptions,
} from "@harsi/repl";

export interface ReplTestFixture {
  readonly rootDir: string;
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly venvPython: string;
  readonly cleanup: () => Promise<void>;
}

let cachedVenvPython: string | null = null;
let cachedVenvDir: string | null = null;

/**
 * Provision an isolated venv once per Vitest worker process so multi-file tests
 * stay fast while still verifying real `uv` / `harsi_kernel` installation.
 */
export async function getSharedTestKernelPython(): Promise<string> {
  if (cachedVenvPython) {
    return cachedVenvPython;
  }
  const base = await mkdtemp(path.join(os.tmpdir(), "harsi-shared-venv-"));
  await bootstrapHarsiHome(base);
  const res = await ensureKernelVenv({ piHome: base, fix: true });
  if (!res.ok) {
    throw new Error(`Failed to provision shared test venv: ${res.summary}`);
  }
  cachedVenvDir = base;
  cachedVenvPython = res.venvPython;
  return res.venvPython;
}

export async function cleanupSharedTestKernelPython(): Promise<void> {
  if (cachedVenvDir) {
    const dir = cachedVenvDir;
    cachedVenvDir = null;
    cachedVenvPython = null;
    await rm(dir, { recursive: true, force: true });
  }
}

export async function createReplTestFixture(
  options?: { installOwnVenv?: boolean },
): Promise<ReplTestFixture> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "harsi-repl-test-"));
  const piHome = path.join(rootDir, "pi-home");
  const workspaceDir = path.join(rootDir, "workspace");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(workspaceDir, { recursive: true });
  await bootstrapHarsiHome(piHome);

  let venvPython: string;
  if (options?.installOwnVenv) {
    const res = await ensureKernelVenv({ piHome, fix: true });
    if (!res.ok) {
      throw new Error(`ensureKernelVenv failed: ${res.summary}`);
    }
    venvPython = res.venvPython;
  } else {
    venvPython = await getSharedTestKernelPython();
  }

  return {
    rootDir,
    piHome,
    workspaceDir,
    venvPython,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

export interface DurableReplBundle {
  readonly fixture: ReplTestFixture;
  readonly controller: ReplExtensionController;
  readonly faux: FauxProviderHandle;
  readonly harness: HarnessType;
  readonly modelId: string;
  readonly providerId: string;
  readonly ctx: Context;
  readonly cleanup: () => Promise<void>;
}

export async function createDurableReplBundle(
  opts?: {
    models?: FauxModelDefinition[];
    replOptions?: Partial<ReplExtensionOptions>;
    instructions?: string;
  },
): Promise<DurableReplBundle> {
  const fixture = await createReplTestFixture();
  const ctx = BACKGROUND_CONTEXT;

  const faux = fauxProvider({
    models: opts?.models ?? [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);

  const controller = createReplExtension({
    piHome: fixture.piHome,
    workspaceDir: fixture.workspaceDir,
    pythonBin: fixture.venvPython,
    ...opts?.replOptions,
  });

  const registry = createRegistry();
  registry.install(controller.extension);

  const storage = new MemoryStorage();
  const model = faux.getModel();
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      env: async (target) =>
        new NodeExecutionEnv({ cwd: target.cwd ?? fixture.workspaceDir }),
      settings: {
        extensions: [controller.extension],
      },
    },
    ctx,
  );

  const root = await harness.root(ctx);
  await root.configure(
    {
      model: { provider: faux.provider.id, modelId: model.id },
      modelTools: [controller.replExecTool],
      ...(opts?.instructions !== undefined ? { instructions: opts.instructions } : {}),
    },
    ctx,
  );

  return {
    fixture,
    controller,
    faux,
    harness,
    modelId: model.id,
    providerId: faux.provider.id,
    ctx,
    cleanup: async () => {
      await controller.shutdownAll();
      await harness.close(ctx).catch(() => undefined);
      await fixture.cleanup();
    },
  };
}

export async function writeWorkspaceFile(
  workspaceDir: string,
  relPath: string,
  content: string,
): Promise<string> {
  const abs = path.join(workspaceDir, relPath);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf8");
  return abs;
}
