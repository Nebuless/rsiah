import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";

const inProcessQueues = new Map<string, Promise<void>>();

const DEFAULT_LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  stale: 15_000,
  update: 5_000,
  retries: {
    retries: 100,
    factor: 1.15,
    minTimeout: 10,
    maxTimeout: 100,
  },
};

async function ensureLockTargetExists(
  filePath: string,
  initialContent: string,
  mode: number,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  if (existsSync(filePath)) {
    return;
  }
  try {
    const handle = await open(filePath, "wx", mode);
    try {
      await handle.writeFile(initialContent, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(filePath, mode);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      return;
    }
    throw error;
  }
}

/**
 * Execute `fn` under both an in-process per-path async queue and a cross-process
 * `proper-lockfile` mutex lock.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options: { readonly initialContent?: string; readonly mode?: number } = {},
): Promise<T> {
  const resolved = path.resolve(filePath);
  const previous = inProcessQueues.get(resolved) ?? Promise.resolve();

  let releaseInProcess!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = previous.then(() => currentGate);
  inProcessQueues.set(resolved, chained);

  await previous;
  try {
    await ensureLockTargetExists(
      resolved,
      options.initialContent ?? "{}\n",
      options.mode ?? 0o600,
    );
    const releaseFileLock = await lockfile.lock(resolved, DEFAULT_LOCK_OPTIONS);
    try {
      return await fn();
    } finally {
      await releaseFileLock();
    }
  } finally {
    releaseInProcess();
    if (inProcessQueues.get(resolved) === chained) {
      inProcessQueues.delete(resolved);
    }
  }
}

/**
 * Atomically write `content` to `filePath` by writing + `fsync`ing a temp file
 * in the same directory and renaming into place, enforcing `mode`.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`,
  );

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, "w", mode);
    await handle.writeFile(content, "utf8");
    await handle.chmod(mode);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, resolved);
    await chmod(resolved, mode);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Read a JSON file if it exists, otherwise return `fallback`.
 */
export async function readJsonFileOrDefault<T>(
  filePath: string,
  fallback: T,
): Promise<T> {
  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) {
    return fallback;
  }
  const raw = await readFile(resolved, "utf8");
  if (raw.trim().length === 0) {
    return fallback;
  }
  return JSON.parse(raw) as T;
}
