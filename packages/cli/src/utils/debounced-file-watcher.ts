import { existsSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

export interface DebouncedFileWatcher {
  readonly filePath: string;
  reloadNow(): void;
  stop(): void;
}

export interface DebouncedFileWatcherOptions {
  readonly debounceMs?: number;
  readonly onError?: (error: Error) => void;
}

function findNearestExistingDirectory(targetDir: string): string {
  let current = path.resolve(targetDir);
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return current;
}

/**
 * Watch a specific target file path with trailing-edge debounce. If the parent
 * directory does not yet exist, watches the nearest existing ancestor until
 * the target directory is created.
 */
export function createDebouncedFileWatcher(
  filePath: string,
  onChange: () => void,
  options: DebouncedFileWatcherOptions = {},
): DebouncedFileWatcher {
  const targetDir = path.dirname(filePath);
  const targetName = path.basename(filePath);
  const debounceMs = options.debounceMs ?? 200;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined;
  let watchedDir: string | undefined;

  const schedule = (): void => {
    if (stopped) {
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) {
        return;
      }
      if (watchedDir !== targetDir && existsSync(targetDir)) {
        attachWatcher();
      }
      onChange();
    }, debounceMs);
  };

  const attachWatcher = (): void => {
    if (stopped) {
      return;
    }
    const dirToWatch = existsSync(targetDir)
      ? targetDir
      : findNearestExistingDirectory(targetDir);
    if (!existsSync(dirToWatch)) {
      return;
    }
    if (watcher && watchedDir === dirToWatch) {
      return;
    }
    watcher?.close();
    watchedDir = dirToWatch;
    try {
      watcher = watch(dirToWatch, (_eventType, filename) => {
        if (stopped) {
          return;
        }
        if (watchedDir !== targetDir && existsSync(targetDir)) {
          attachWatcher();
        }
        if (
          filename === null ||
          filename === targetName ||
          watchedDir !== targetDir
        ) {
          schedule();
        }
      });
      watcher.on("error", (err) => {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    } catch (error) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  };

  attachWatcher();

  return {
    filePath,
    reloadNow(): void {
      onChange();
    },
    stop(): void {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      watcher?.close();
      watcher = undefined;
    },
  };
}
