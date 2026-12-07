import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface KernelVenvOptions {
  readonly piHome: string;
  readonly fix?: boolean;
  readonly pythonBin?: string;
  readonly kernelSourceDir?: string;
}

export interface KernelVenvResult {
  readonly ok: boolean;
  readonly fixed: boolean;
  readonly venvDir: string;
  readonly venvPython: string;
  readonly kernelDir: string | null;
  readonly kernelHash: string | null;
  readonly pythonVersion: string | null;
  readonly summary: string;
}

export function resolveKernelSourceDir(explicit?: string): string | null {
  if (explicit && existsSync(path.join(explicit, "pyproject.toml"))) {
    return path.resolve(explicit);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "..", "python", "harsi_kernel"),
    path.resolve(here, "..", "..", "python", "harsi_kernel"),
    path.resolve(process.cwd(), "python", "harsi_kernel"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "pyproject.toml"))) {
      return candidate;
    }
  }
  return null;
}

async function collectFilesSorted(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === "__pycache__" || entry.name === ".pytest_cache" || entry.name.endsWith(".egg-info")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectFilesSorted(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

export async function computeKernelSourceHash(kernelDir: string): Promise<string> {
  const files: string[] = [];
  await collectFilesSorted(kernelDir, files);
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(path.relative(kernelDir, file));
    hash.update(await readFile(file));
  }
  return hash.digest("hex");
}

async function hasUv(): Promise<boolean> {
  try {
    await execFileAsync("uv", ["--version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function verifyKernelImports(
  venvPython: string,
): Promise<{ ok: boolean; version: string | null; error?: string }> {
  try {
    const { stdout } = await execFileAsync(
      venvPython,
      [
        "-c",
        [
          "import sys",
          "import harsi_kernel.worker, harsi_kernel.rpc_client, harsi_kernel.validators, harsi_kernel.snapshot",
          "from harsi_kernel.namespaces import NAMESPACE_NAMES",
          "assert 'media' in NAMESPACE_NAMES",
          "print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}')",
        ].join("; "),
      ],
      { timeout: 10_000 },
    );
    return { ok: true, version: stdout.trim() };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, version: null, error: msg };
  }
}

async function installKernelWithUv(
  venvDir: string,
  venvPython: string,
  kernelDir: string,
  pythonBin?: string,
): Promise<void> {
  const venvArgs = ["venv", venvDir];
  if (pythonBin) {
    venvArgs.push("--python", pythonBin);
  }
  if (!existsSync(venvPython)) {
    await execFileAsync("uv", venvArgs, { timeout: 15_000 });
  }

  try {
    await execFileAsync(
      "uv",
      ["pip", "install", "--python", venvPython, "--offline", "-e", kernelDir],
      { timeout: 20_000 },
    );
  } catch {
    await execFileAsync(
      "uv",
      ["pip", "install", "--python", venvPython, "-e", kernelDir],
      { timeout: 60_000 },
    );
  }
}

async function installKernelWithStdlib(
  venvDir: string,
  venvPython: string,
  kernelDir: string,
  pythonBin: string,
): Promise<void> {
  if (!existsSync(venvPython)) {
    await execFileAsync(pythonBin, ["-m", "venv", venvDir], { timeout: 20_000 });
  }
  await execFileAsync(venvPython, ["-m", "pip", "install", "-e", kernelDir], {
    timeout: 60_000,
  });
}

/**
 * Verify or install `python/harsi_kernel` inside `<piHome>/venv`.
 */
export async function ensureKernelVenv(
  options: KernelVenvOptions,
): Promise<KernelVenvResult> {
  const piHome = path.resolve(options.piHome);
  const venvDir = path.join(piHome, "venv");
  const venvPython = path.join(venvDir, "bin", "python");
  const hashStampPath = path.join(venvDir, ".harsi-kernel-hash");
  const kernelDir = resolveKernelSourceDir(options.kernelSourceDir);
  const kernelHash = kernelDir ? await computeKernelSourceHash(kernelDir) : null;

  let installedHash: string | null = null;
  try {
    installedHash = (await readFile(hashStampPath, "utf8")).trim();
  } catch {
    installedHash = null;
  }

  const checkExisting = async (): Promise<KernelVenvResult | null> => {
    if (!existsSync(venvPython)) {
      return null;
    }
    const verify = await verifyKernelImports(venvPython);
    if (!verify.ok) {
      return null;
    }
    if (kernelHash !== null && installedHash !== kernelHash) {
      return null;
    }
    return {
      ok: true,
      fixed: false,
      venvDir,
      venvPython,
      kernelDir,
      kernelHash,
      pythonVersion: verify.version,
      summary: `Python venv and harsi_kernel verified (${verify.version ?? "unknown"}) at ${venvDir}`,
    };
  };

  const existing = await checkExisting();
  if (existing) {
    return existing;
  }

  if (!options.fix) {
    const reason = !existsSync(venvPython)
      ? `Python venv missing at ${venvDir}`
      : !kernelDir
        ? "harsi_kernel source directory not found"
        : "harsi_kernel is not installed or is out of date in venv";
    return {
      ok: false,
      fixed: false,
      venvDir,
      venvPython,
      kernelDir,
      kernelHash,
      pythonVersion: null,
      summary: reason,
    };
  }

  if (!kernelDir) {
    return {
      ok: false,
      fixed: false,
      venvDir,
      venvPython,
      kernelDir: null,
      kernelHash: null,
      pythonVersion: null,
      summary: "Cannot install harsi_kernel: python/harsi_kernel source directory not found",
    };
  }

  try {
    if (await hasUv()) {
      await installKernelWithUv(venvDir, venvPython, kernelDir, options.pythonBin);
    } else {
      await installKernelWithStdlib(
        venvDir,
        venvPython,
        kernelDir,
        options.pythonBin ?? "python3",
      );
    }

    if (kernelHash) {
      await writeFile(hashStampPath, `${kernelHash}\n`, "utf8");
    }

    const verified = await verifyKernelImports(venvPython);
    if (!verified.ok) {
      return {
        ok: false,
        fixed: false,
        venvDir,
        venvPython,
        kernelDir,
        kernelHash,
        pythonVersion: null,
        summary: `harsi_kernel verification failed after install: ${verified.error ?? "unknown error"}`,
      };
    }

    return {
      ok: true,
      fixed: true,
      venvDir,
      venvPython,
      kernelDir,
      kernelHash,
      pythonVersion: verified.version,
      summary: `Installed and verified harsi_kernel (${verified.version ?? "unknown"}) in ${venvDir}`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      fixed: false,
      venvDir,
      venvPython,
      kernelDir,
      kernelHash,
      pythonVersion: null,
      summary: `Failed to install harsi_kernel into ${venvDir}: ${msg}`,
    };
  }
}
