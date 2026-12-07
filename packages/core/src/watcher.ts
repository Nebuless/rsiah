import path from "node:path";
import { BACKGROUND_CONTEXT } from "./adapters/chord.js";
import {
  type FileChange,
  getOrThrow,
  NodeExecutionEnv,
} from "./adapters/durable.js";
import {
  Tier3IntegrityError,
  type Tier3Pin,
  verifyTier3Digests,
} from "./tier3-pin.js";

export const DEFAULT_WATCH_DEBOUNCE_MS = 200;

export interface HarnessReloadEvent {
  readonly paths: readonly string[];
  readonly timestamp: number;
}

export interface HarnessWatcherOptions {
  readonly harnessDir: string;
  readonly pin: Tier3Pin;
  readonly debounceMs?: number;
  readonly mode?: "native" | "polling";
  readonly onReload: (event: HarnessReloadEvent) => void | Promise<void>;
  readonly onTamper: (error: Tier3IntegrityError) => void | Promise<void>;
  readonly onError?: (error: Error) => void;
}

export interface HarnessWatcher {
  readonly mode: "native" | "polling";
  stop(): Promise<void>;
}

/**
 * Watch `<piHome>/harness/` with a `200 ms` debounce window.
 * Every reload attempt re-verifies pinned Tier-3 SHA-256 digests first;
 * if verification fails, reload is blocked and `onTamper` is invoked.
 */
export async function watchHarnessDirectory(
  options: HarnessWatcherOptions,
): Promise<HarnessWatcher> {
  const resolvedHarness = path.resolve(options.harnessDir);
  const debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pendingPaths = new Set<string>();
  let verificationQueue: Promise<void> = Promise.resolve();

  const flush = (): void => {
    if (stopped) {
      return;
    }
    const snapshotPaths = [...pendingPaths];
    pendingPaths.clear();

    verificationQueue = verificationQueue.then(async () => {
      if (stopped) {
        return;
      }
      try {
        await verifyTier3Digests(options.pin, resolvedHarness);
        if (stopped) {
          return;
        }
        await options.onReload({
          paths: snapshotPaths,
          timestamp: Date.now(),
        });
      } catch (error) {
        if (error instanceof Tier3IntegrityError) {
          await options.onTamper(error);
          return;
        }
        options.onError?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  };

  const onChange = (change: FileChange): void => {
    if (stopped) {
      return;
    }
    if (change.kind === "failed") {
      options.onError?.(change.error);
      return;
    }
    if (change.kind === "paths") {
      for (const changedPath of change.paths) {
        const rel = path.relative(resolvedHarness, changedPath);
        if (
          rel === ".git" ||
          rel.startsWith(`.git${path.sep}`) ||
          rel.startsWith("../")
        ) {
          continue;
        }
        pendingPaths.add(changedPath);
      }
      if (pendingPaths.size === 0) {
        return;
      }
    } else {
      pendingPaths.add(resolvedHarness);
    }

    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, debounceMs);
  };

  const env = new NodeExecutionEnv({
    cwd: resolvedHarness,
    ...(options.mode ? { watch: { mode: options.mode } } : {}),
  });

  const watcher = getOrThrow(
    await env.watch(
      [
        {
          path: resolvedHarness,
          recursive: true,
          exclude: { names: [".git"] },
        },
      ],
      onChange,
      BACKGROUND_CONTEXT,
    ),
  );

  return {
    mode: watcher.mode,
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pendingPaths.clear();
      await watcher.stop(BACKGROUND_CONTEXT);
      await verificationQueue;
    },
  };
}
