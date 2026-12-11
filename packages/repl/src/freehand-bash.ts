import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  defineTool,
  int,
  obj,
  opt,
  str,
  type JsonObject,
  type ToolRegistration,
} from "@harsi/core";
import { guardToolCommand } from "@harsi/guardrails";

export const DEFAULT_FREEHAND_BASH_TIMEOUT_S = 120;
export const MAX_FREEHAND_BASH_TIMEOUT_S = 86_400;
export const DEFAULT_FREEHAND_OUTPUT_MAX_CHARS = 40_000;
const MAX_READ_BYTES = 4_000_000;
const HALF_READ_BYTES = 2_000_000;

export interface FreehandBashToolOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly role?: string;
  readonly defaultTimeoutS?: number;
  readonly maxOutputChars?: number;
}

const freehandBashParams = obj({
  command: str(),
  timeout_s: opt(int({ minimum: 1, maximum: MAX_FREEHAND_BASH_TIMEOUT_S })),
});

/**
 * FreeHand-compatible middle truncation: keeps equal head and tail slices and
 * points the model to the full output file on disk.
 */
export function truncateMiddle(
  text: string,
  limit: number,
  fullPath?: string,
): { readonly text: string; readonly truncated: boolean } {
  if (limit <= 0 || text.length <= limit) {
    return { text, truncated: false };
  }
  const head = Math.floor(limit / 2);
  const tail = limit - head;
  const removed = text.length - head - tail;
  const where = fullPath ? `; full output: ${fullPath}` : "";
  return {
    text: `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited
    }
  }
}

async function readBoundedOutput(outfile: string): Promise<string> {
  const info = await stat(outfile);
  const size = info.size;
  const handle = await open(outfile, fsConstants.O_RDONLY);
  try {
    if (size <= MAX_READ_BYTES) {
      const buf = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return buf.subarray(0, offset).toString("utf8");
    }

    const headBuf = Buffer.alloc(HALF_READ_BYTES);
    let headRead = 0;
    while (headRead < HALF_READ_BYTES) {
      const { bytesRead } = await handle.read(
        headBuf,
        headRead,
        HALF_READ_BYTES - headRead,
        headRead,
      );
      if (bytesRead <= 0) break;
      headRead += bytesRead;
    }

    const tailStart = size - HALF_READ_BYTES;
    const tailBuf = Buffer.alloc(HALF_READ_BYTES);
    let tailRead = 0;
    while (tailRead < HALF_READ_BYTES) {
      const { bytesRead } = await handle.read(
        tailBuf,
        tailRead,
        HALF_READ_BYTES - tailRead,
        tailStart + tailRead,
      );
      if (bytesRead <= 0) break;
      tailRead += bytesRead;
    }

    const omitted = size - MAX_READ_BYTES;
    return (
      headBuf.subarray(0, headRead).toString("utf8") +
      `\n…[${omitted} bytes omitted here; full output: ${outfile}]…\n` +
      tailBuf.subarray(0, tailRead).toString("utf8")
    );
  } finally {
    await handle.close();
  }
}

/**
 * Create the model-facing FreeHand `bash` tool (`callers: ["model"]`) so the
 * LLM can choose directly between `bash` (FreeHand shell execution) and
 * `repl_exec` (stateful Python REPL).
 */
export function createFreehandBashTool(
  options: FreehandBashToolOptions,
): ToolRegistration {
  const defaultTimeoutS =
    options.defaultTimeoutS ?? DEFAULT_FREEHAND_BASH_TIMEOUT_S;
  const maxOutputChars =
    options.maxOutputChars ?? DEFAULT_FREEHAND_OUTPUT_MAX_CHARS;
  let callSeq = 0;

  return defineTool({
    name: "bash",
    description:
      `Run a bash command (bash -lc) in the workspace. Returns combined stdout+stderr and the exit code; ` +
      `the process group is killed after timeout_s seconds (default ${defaultTimeoutS}). ` +
      `For a job that should keep running, start it detached and log to a file: ` +
      `nohup CMD > LOG 2>&1 &  then read LOG later.`,
    parameters: freehandBashParams,
    callers: ["model"],
    replay: "unsafe",
    execute: async (args, api, context) => {
      const workspaceDir = path.resolve(
        api.env?.cwd ?? options.workspaceDir,
      );
      const command = args.command;
      const timeoutS = args.timeout_s ?? defaultTimeoutS;
      if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > MAX_FREEHAND_BASH_TIMEOUT_S) {
        return {
          output: [
            {
              type: "text",
              text: `bash: timeout_s must be an integer between 1 and ${MAX_FREEHAND_BASH_TIMEOUT_S} seconds, got ${String(timeoutS)}; the command was not run`,
            },
          ],
          isError: true,
          details: { command, exitCode: 1, killed: false },
        };
      }

      const cmdDecision = guardToolCommand({
        command,
        workspaceDir,
        piHome: options.piHome,
        ...(options.role !== undefined ? { role: options.role } : {}),
      });
      if (!cmdDecision.allowed) {
        throw new Error(
          cmdDecision.reason ?? `Command denied (${cmdDecision.code ?? "exec"})`,
        );
      }

      callSeq += 1;
      const convSegment = String(api.conversationId ?? "default").replace(
        /[^a-zA-Z0-9._-]/g,
        "_",
      );
      const outDir = path.join(
        options.piHome,
        "sessions",
        "bash-outputs",
        convSegment,
      );
      await mkdir(outDir, { recursive: true, mode: 0o700 });
      const outfile = path.join(
        outDir,
        `bash_${Date.now()}_c${callSeq}.txt`,
      );

      await mkdir(workspaceDir, { recursive: true });
      const startedAt = Date.now();
      const shell = process.platform === "win32" ? "bash" : "/bin/bash";

      const handle = await open(
        outfile,
        fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_TRUNC | fsConstants.O_APPEND,
        0o600,
      );
      let exitCode = 0;
      let killed = false;
      let cancelled = false;
      try {
        const header = Buffer.from(`$ ${command}\n`, "utf8");
        await handle.write(header);

        const child = spawn(shell, ["-lc", command], {
          cwd: workspaceDir,
          detached: true,
          stdio: ["ignore", handle.fd, handle.fd],
          env: { ...process.env },
        });

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (cb: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsubscribeCancel?.();
            cb();
          };

          const timer = setTimeout(() => {
            killed = true;
            killProcessGroup(child.pid);
          }, timeoutS * 1000);

          let unsubscribeCancel: (() => void) | undefined;
          const maybeCtx = context as
            | {
                readonly onCancel?: (fn: () => void) => () => void;
                readonly isCancelled?: () => boolean;
              }
            | undefined;
          if (maybeCtx?.isCancelled?.()) {
            cancelled = true;
            killProcessGroup(child.pid);
          } else if (typeof maybeCtx?.onCancel === "function") {
            unsubscribeCancel = maybeCtx.onCancel(() => {
              cancelled = true;
              killProcessGroup(child.pid);
            });
          }

          child.once("error", (err) => {
            finish(() => reject(err));
          });
          child.once("close", (code, sig) => {
            exitCode = code !== null ? code : sig ? 128 : 1;
            finish(() => resolve());
          });
        });
      } finally {
        await handle.close();
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      const durationS = Number((durationMs / 1000).toFixed(1));

      let rawText = await readBoundedOutput(outfile);
      const prefix = `$ ${command}\n`;
      if (rawText.startsWith(prefix)) {
        rawText = rawText.slice(prefix.length);
      }

      const { text: shown, truncated } = truncateMiddle(
        rawText,
        maxOutputChars,
        outfile,
      );
      const tail = killed
        ? `[killed after ${timeoutS}s timeout]`
        : cancelled
          ? `[aborted after ${durationS.toFixed(1)}s]`
          : `[exit ${exitCode}, ${durationS.toFixed(1)}s]`;

      const trimmedShown = shown.replace(/\n+$/, "");
      const formatted =
        trimmedShown.trim().length > 0 ? `${trimmedShown}\n${tail}` : tail;

      const details: JsonObject = {
        command,
        stdout: shown,
        exitCode,
        killed,
        cancelled,
        durationMs,
        durationS,
        truncated,
        fullOutputPath: outfile,
      };

      return {
        output: [{ type: "text", text: formatted }],
        isError: killed || cancelled || exitCode !== 0,
        details,
      };
    },
  });
}

export function getFreehandBashOutputsRoot(piHome: string): string {
  return path.join(piHome || process.env.HARSI_HOME || path.join(os.homedir(), ".harsi"), "sessions", "bash-outputs");
}
