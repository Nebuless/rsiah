import { execFile, spawn } from "node:child_process";
import { constants as fsConstants, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  bool,
  defineTool,
  int,
  type JsonObject,
  num,
  obj,
  opt,
  str,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@harsi/core";
import {
  guardToolCommand,
  guardToolPath,
  scanContent,
  type ToolAction,
} from "@harsi/guardrails";

const execFileAsync = promisify(execFile);

const MAX_READ_LINES = 2_000;
const MAX_READ_BYTES = 256 * 1024;
const MAX_BASH_OUTPUT_BYTES = 32 * 1024;
const MAX_GLOB_FILES = 5_000;
const MAX_GREP_MATCHES = 200;

export interface ExtendedCodingToolsOptions {
  readonly workspaceDir: string;
  readonly piHome: string;
  readonly role?: string;
  readonly envId?: string;
  readonly configuredGatePaths?: readonly string[];
}

const pathMutationQueues = new Map<string, Promise<unknown>>();

async function withPathMutationQueue<T>(
  queueKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = pathMutationQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  pathMutationQueues.set(queueKey, tail);
  try {
    return await next;
  } finally {
    if (pathMutationQueues.get(queueKey) === tail) {
      pathMutationQueues.delete(queueKey);
    }
  }
}

function resolveWorkspaceTarget(
  workspaceDir: string,
  rawTarget: string,
): string {
  return path.resolve(workspaceDir, rawTarget);
}

function assertPathAllowed(
  options: ExtendedCodingToolsOptions,
  targetPath: string,
  action: ToolAction,
  workspaceDir: string,
): string {
  const resolved = resolveWorkspaceTarget(workspaceDir, targetPath);
  const decision = guardToolPath({
    targetPath: resolved,
    action,
    workspaceDir,
    piHome: options.piHome,
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.configuredGatePaths !== undefined
      ? { configuredGatePaths: options.configuredGatePaths }
      : {}),
  });
  if (!decision.allowed) {
    throw new Error(decision.reason ?? `Path access denied (${decision.code ?? action})`);
  }
  return resolved;
}

function isSubpathOrEqual(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function resolveBackgroundLogPath(
  options: ExtendedCodingToolsOptions,
  workspaceDir: string,
  rawLogPath?: string,
): Promise<{ logPath: string; allowedRoot: string }> {
  const realTmpDir = safeRealpath(os.tmpdir());
  const resolvedTmpDir = path.resolve(os.tmpdir());
  const realPiHome = safeRealpath(options.piHome);
  const resolvedPiHome = path.resolve(options.piHome);
  const realWorkspace = safeRealpath(workspaceDir);
  const resolvedWorkspace = path.resolve(workspaceDir);

  if (!rawLogPath || rawLogPath.trim().length === 0) {
    const bgDir = await mkdtemp(path.join(realTmpDir, "harsi-bg-logs-"));
    await chmod(bgDir, 0o700);
    const defaultLogPath = path.join(bgDir, `bg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
    const decision = guardToolPath({
      targetPath: defaultLogPath,
      action: "write",
      workspaceDir: realTmpDir,
      piHome: options.piHome,
      ...(options.role !== undefined ? { role: options.role } : {}),
    });
    if (!decision.allowed) {
      throw new Error(decision.reason ?? `Path access denied (${decision.code ?? "write"})`);
    }
    return { logPath: defaultLogPath, allowedRoot: realTmpDir };
  }
  if (rawLogPath.includes("\0") || rawLogPath.replace(/\\/g, "/").split("/").some((seg) => seg === "..")) {
    throw new Error("Blocked logPath: path traversal or null byte is not allowed");
  }

  const resolved = resolveWorkspaceTarget(workspaceDir, rawLogPath);

  if (
    !isSubpathOrEqual(resolved, realWorkspace) &&
    !isSubpathOrEqual(resolved, resolvedWorkspace) &&
    !isSubpathOrEqual(resolved, realPiHome) &&
    !isSubpathOrEqual(resolved, resolvedPiHome) &&
    (isSubpathOrEqual(resolved, realTmpDir) || isSubpathOrEqual(resolved, resolvedTmpDir))
  ) {
    const tmpTarget = isSubpathOrEqual(resolved, realTmpDir)
      ? resolved
      : path.join(realTmpDir, path.relative(resolvedTmpDir, resolved));
    const decision = guardToolPath({
      targetPath: tmpTarget,
      action: "write",
      workspaceDir: realTmpDir,
      piHome: options.piHome,
      ...(options.role !== undefined ? { role: options.role } : {}),
    });
    if (!decision.allowed) {
      throw new Error(decision.reason ?? `Path access denied (${decision.code ?? "write"})`);
    }
    return { logPath: tmpTarget, allowedRoot: realTmpDir };
  }

  return {
    logPath: assertPathAllowed(options, rawLogPath, "write", workspaceDir),
    allowedRoot: realWorkspace,
  };
}

async function openSafeBackgroundLog(
  options: ExtendedCodingToolsOptions,
  workspaceDir: string,
  rawLogPath?: string,
): Promise<{ logPath: string; logHandle: Awaited<ReturnType<typeof open>> }> {
  const { logPath: resolvedLogPath, allowedRoot } = await resolveBackgroundLogPath(
    options,
    workspaceDir,
    rawLogPath,
  );
  const parentDir = path.dirname(resolvedLogPath);
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  const realCandidate = path.join(realParent, path.basename(resolvedLogPath));
  const parentDecision = guardToolPath({
    targetPath: realCandidate,
    action: "write",
    workspaceDir: allowedRoot,
    piHome: options.piHome,
    ...(options.role !== undefined ? { role: options.role } : {}),
  });
  if (!parentDecision.allowed) {
    throw new Error(parentDecision.reason ?? `Blocked logPath: parent resolved outside allowed root`);
  }

  const flags =
    fsConstants.O_RDWR |
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let openTarget = realCandidate;
  let dirHandle: Awaited<ReturnType<typeof open>> | null = null;
  if (process.platform === "linux") {
    // Pin the validated parent directory inode (openat-equivalent via /proc/self/fd/<dirfd>/<name>)
    // so a concurrent parent rename cannot redirect O_CREAT outside allowedRoot.
    const dirFlags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
    dirHandle = await open(realParent, dirFlags);
    try {
      const pinnedDir = await readlink(`/proc/self/fd/${dirHandle.fd}`);
      const pinnedCandidate = path.join(pinnedDir, path.basename(resolvedLogPath));
      const pinnedDecision = guardToolPath({
        targetPath: pinnedCandidate,
        action: "write",
        workspaceDir: allowedRoot,
        piHome: options.piHome,
        ...(options.role !== undefined ? { role: options.role } : {}),
      });
      if (!pinnedDecision.allowed) {
        throw new Error(pinnedDecision.reason ?? "Blocked logPath: pinned parent resolved outside allowed root");
      }
      openTarget = `/proc/self/fd/${dirHandle.fd}/${path.basename(resolvedLogPath)}`;
    } catch (err) {
      await dirHandle.close();
      throw err;
    }
  }

  let logHandle: Awaited<ReturnType<typeof open>>;
  try {
    logHandle = await open(openTarget, flags, 0o600);
  } finally {
    if (dirHandle) {
      await dirHandle.close();
    }
  }
  try {
    const info = await logHandle.stat();
    if (!info.isFile()) {
      throw new Error("Blocked logPath: target must be a regular file");
    }
    // Re-verify the opened file descriptor's resolved path.
    let verifiedPath: string | null = null;
    if (process.platform === "linux") {
      try {
        verifiedPath = await readlink(`/proc/self/fd/${logHandle.fd}`);
      } catch {
        verifiedPath = null;
      }
    }
    if (!verifiedPath) {
      const postReal = await realpath(realCandidate);
      const postStat = await stat(postReal);
      if (postStat.dev !== info.dev || postStat.ino !== info.ino) {
        throw new Error("Blocked logPath: file changed during open");
      }
      verifiedPath = postReal;
    }
    const fdDecision = guardToolPath({
      targetPath: verifiedPath,
      action: "write",
      workspaceDir: allowedRoot,
      piHome: options.piHome,
      ...(options.role !== undefined ? { role: options.role } : {}),
    });
    if (!fdDecision.allowed) {
      throw new Error(fdDecision.reason ?? "Blocked logPath: opened file resolved outside allowed root");
    }
  } catch (err) {
    await logHandle.close();
    throw err;
  }
  return { logPath: realCandidate, logHandle };
}

function assertContentClean(content: string, actionLabel: string): void {
  const scan = scanContent(content);
  if (!scan.clean) {
    const categories = [...new Set(scan.findings.map((f) => f.category))].join(", ");
    throw new Error(`Blocked ${actionLabel}: content failed security scan (${categories})`);
  }
}

function createUnifiedDiff(filePath: string, before: string, after: string): string {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldStart = Math.max(1, prefix - 2);
  const newStart = oldStart;
  const oldSlice = oldLines.slice(oldStart - 1, oldLines.length - suffix + 2);
  const newSlice = newLines.slice(newStart - 1, newLines.length - suffix + 2);
  const contextBefore = oldLines.slice(oldStart - 1, prefix);
  const contextAfter = oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + 2);
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);

  const lines = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${oldStart},${oldSlice.length} +${newStart},${newSlice.length} @@`,
    ...contextBefore.map((l) => ` ${l}`),
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    ...contextAfter.map((l) => ` ${l}`),
  ];
  return lines.join("\n");
}

function effectiveWorkspaceDir(
  options: ExtendedCodingToolsOptions,
  api: ToolExecutionApi,
): string {
  return path.resolve(api.env?.cwd || options.workspaceDir || process.cwd());
}

function effectiveEnvId(options: ExtendedCodingToolsOptions): string {
  return options.envId ?? "local";
}

async function listFilesRecursively(
  rootDir: string,
  baseDir: string,
  pattern: string,
  out: string[],
): Promise<void> {
  if (out.length >= MAX_GLOB_FILES) {
    return;
  }
  const entries = await readdir(rootDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= MAX_GLOB_FILES) {
      return;
    }
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }
    const full = path.join(rootDir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      await listFilesRecursively(full, baseDir, pattern, out);
    } else if (entry.isFile()) {
      if (path.matchesGlob(rel, pattern) || path.matchesGlob(entry.name, pattern)) {
        out.push(rel);
      }
    }
  }
}

async function runGlobSearch(
  searchDir: string,
  workspaceDir: string,
  pattern: string,
): Promise<{ files: string[]; truncated: boolean }> {
  try {
    const { stdout } = await execFileAsync(
      "rg",
      ["--files", "--glob", pattern, "."],
      {
        cwd: searchDir,
        maxBuffer: 16 * 1024 * 1024,
        shell: false,
      },
    );
    const lines = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const abs = path.resolve(searchDir, line);
        return path.relative(workspaceDir, abs).replace(/\\/g, "/");
      })
      .sort((a, b) => a.localeCompare(b));
    if (lines.length > MAX_GLOB_FILES) {
      return { files: lines.slice(0, MAX_GLOB_FILES), truncated: true };
    }
    return { files: lines, truncated: false };
  } catch (error) {
    const err = error as { code?: number | string };
    // Exit code 1 means rg found 0 files; fall back only if rg missing or pattern errored.
    if (err.code === 1) {
      return { files: [], truncated: false };
    }
    const files: string[] = [];
    await listFilesRecursively(searchDir, workspaceDir, pattern, files);
    return {
      files,
      truncated: files.length >= MAX_GLOB_FILES,
    };
  }
}

export type GrepMatch = {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
};

async function runGrepSearch(
  searchDir: string,
  workspaceDir: string,
  pattern: string,
  globFilter: string | undefined,
  ignoreCase: boolean,
): Promise<GrepMatch[]> {
  const rgArgs = ["--json", "--max-count", String(MAX_GREP_MATCHES)];
  if (ignoreCase) {
    rgArgs.push("-i");
  }
  if (globFilter) {
    rgArgs.push("--glob", globFilter);
  }
  rgArgs.push("--", pattern, searchDir);

  let stdout = "";
  try {
    const res = await execFileAsync("rg", rgArgs, {
      cwd: workspaceDir,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
    });
    stdout = res.stdout;
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; message?: string };
    if (err.code === 1) {
      return [];
    }
    if (typeof err.stdout === "string" && err.stdout.length > 0) {
      stdout = err.stdout;
    } else {
      throw new Error(`grep failed: ${err.message ?? "unknown error"}`);
    }
  }

  const matches: GrepMatch[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: {
      type?: string;
      data?: {
        path?: { text?: string };
        line_number?: number;
        lines?: { text?: string };
        submatches?: Array<{ start?: number }>;
      };
    };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    if (parsed.type !== "match" || !parsed.data) {
      continue;
    }
    const rawFile = parsed.data.path?.text ?? "";
    const relFile = path.relative(workspaceDir, path.resolve(workspaceDir, rawFile)).replace(/\\/g, "/");
    matches.push({
      path: relFile,
      line: parsed.data.line_number ?? 0,
      column: (parsed.data.submatches?.[0]?.start ?? 0) + 1,
      text: (parsed.data.lines?.text ?? "").replace(/\r?\n$/, ""),
    });
    if (matches.length >= MAX_GREP_MATCHES) {
      break;
    }
  }
  return matches;
}

const readParams = obj({
  path: str(),
  offset: opt(int({ minimum: 1 })),
  limit: opt(int({ minimum: 1 })),
});

const writeParams = obj({
  path: str(),
  content: str(),
});

const editParams = obj({
  path: str(),
  oldText: str(),
  newText: str(),
});

const bashParams = obj({
  command: str(),
  cwd: opt(str()),
  timeout: opt(num({ minimum: 0.1, maximum: 600 })),
  background: opt(bool()),
  backgroundAfterMs: opt(int({ minimum: 100, maximum: 600_000 })),
  logPath: opt(str()),
});

const globParams = obj({
  pattern: str(),
  path: opt(str()),
});

const grepParams = obj({
  pattern: str(),
  path: opt(str()),
  glob: opt(str()),
  ignoreCase: opt(bool()),
});

const lsParams = obj({
  path: opt(str()),
});

/**
 * Create the Phase 2 `ExtendedCodingTools` suite (`read`, `write`, `edit`,
 * `bash`, `glob`, `find`, `grep`, `ls`), all scoped to `callers: ["tools"]`
 * so the LLM calls them exclusively through `repl_exec`.
 */
export function createExtendedCodingTools(
  options: ExtendedCodingToolsOptions,
): readonly ToolRegistration[] {
  const mediaTool = defineTool({
    name: "media.view",
    description: "Read a guarded workspace image for a REPL attachment.",
    parameters: obj({ path: str(), maxBytes: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })) }),
    callers: ["tools"],
    replay: "safe",
    execute: async (args, api) => {
      const workspace = effectiveWorkspaceDir(options, api);
      const raw = args.path.startsWith("~/") ? path.join(os.homedir(), args.path.slice(2)) : args.path;
      const decision = guardToolPath({ targetPath: raw, action: "read", workspaceDir: workspace, piHome: options.piHome });
      if (!decision.allowed) throw new Error(decision.reason ?? "Image path denied");
      const resolved = path.resolve(workspace, raw);
      const handle = await open(resolved, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      try {
        const actual = await realpath(`${process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"}/${handle.fd}`);
        const relative = path.relative(await realpath(workspace), actual);
        if (relative.startsWith("..") || path.isAbsolute(relative) || /(?:^|\/)(?:\.ssh|\.aws|(?:\.harsi|\.pi)\/credentials)(?:\/|$)/.test(actual)) {
          throw new Error("Image path is outside the workspace or protected");
        }
        const checked = guardToolPath({ targetPath: actual, action: "read", workspaceDir: workspace, piHome: options.piHome });
        if (!checked.allowed) throw new Error(checked.reason ?? "Image path denied");
        const info = await handle.stat();
        const limit = args.maxBytes ?? 8 * 1024 * 1024;
        if (!info.isFile() || info.size > limit) throw new Error(`Image must be a regular file no larger than ${limit} bytes`);
        const buffer = Buffer.alloc(Math.min(info.size + 1, limit + 1));
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > limit || length > info.size) throw new Error(`Image exceeds ${limit} bytes or changed during reading`);
        const data = buffer.subarray(0, length);
        const ext = path.extname(actual).toLowerCase();
        const mimeType = ext === ".png" && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image/png"
          : [".jpg", ".jpeg"].includes(ext) && data.subarray(0, 3).equals(Buffer.from([255,216,255])) ? "image/jpeg"
          : ext === ".gif" && ["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii")) ? "image/gif"
          : ext === ".webp" && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP" ? "image/webp" : null;
        if (!mimeType) throw new Error("Unsupported image or file extension does not match image signature");
        assertContentClean(data.toString("latin1"), "image");
        return { output: [{ type: "text", text: "Image loaded" }], details: { data: data.toString("base64"), mimeType, bytes: length } };
      } finally { await handle.close(); }
    },
  });

  const readTool = defineTool({
    name: "read",
    description: "Read a workspace UTF-8 text file with optional 1-based line offset and limit.",
    parameters: readParams,
    callers: ["tools"],
    replay: "safe",
    execute: async (args, api) => {
      const workspaceDir = effectiveWorkspaceDir(options, api);
      const resolved = assertPathAllowed(options, args.path, "read", workspaceDir);
      const rawBuf = await readFile(resolved);
      if (rawBuf.includes(0)) {
        throw new Error(`Cannot read binary file: ${args.path}`);
      }
      const text = rawBuf.toString("utf8");
      const allLines = text.split("\n");
      const startLine = args.offset ?? 1;
      const maxLines = Math.min(args.limit ?? MAX_READ_LINES, MAX_READ_LINES);
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
      let joined = slice.join("\n");
      let truncated = startLine - 1 + slice.length < allLines.length;
      if (Buffer.byteLength(joined, "utf8") > MAX_READ_BYTES) {
        joined = Buffer.from(joined, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
        truncated = true;
      }
      return {
        output: [{ type: "text", text: joined }],
        details: {
          path: args.path,
          totalLines: allLines.length,
          startLine,
          endLine: startLine + slice.length - 1,
          truncated,
        },
      };
    },
  });

  const writeTool = defineTool({
    name: "write",
    description: "Write or overwrite a file in the workspace with per-path serialization and guardrails.",
    parameters: writeParams,
    callers: ["tools"],
    replay: "unsafe",
    execute: async (args, api) => {
      const workspaceDir = effectiveWorkspaceDir(options, api);
      const resolved = assertPathAllowed(options, args.path, "write", workspaceDir);
      assertContentClean(args.content, "write");
      const queueKey = `${effectiveEnvId(options)}::${resolved}`;
      const bytesWritten = await withPathMutationQueue(queueKey, async () => {
        await mkdir(path.dirname(resolved), { recursive: true });
        await writeFile(resolved, args.content, "utf8");
        return Buffer.byteLength(args.content, "utf8");
      });
      return {
        output: [{ type: "text", text: `Wrote ${bytesWritten} bytes to ${args.path}` }],
        details: { path: args.path, bytesWritten },
      };
    },
  });

  const editTool = defineTool({
    name: "edit",
    description: "Replace an exact substring in a workspace file and return a unified diff.",
    parameters: editParams,
    callers: ["tools"],
    replay: "unsafe",
    execute: async (args, api) => {
      const workspaceDir = effectiveWorkspaceDir(options, api);
      const resolved = assertPathAllowed(options, args.path, "write", workspaceDir);
      assertContentClean(args.newText, "edit");
      if (args.oldText.length === 0) {
        throw new Error("oldText must be non-empty");
      }
      const queueKey = `${effectiveEnvId(options)}::${resolved}`;
      const result = await withPathMutationQueue(queueKey, async () => {
        const before = await readFile(resolved, "utf8");
        const firstIdx = before.indexOf(args.oldText);
        if (firstIdx === -1) {
          throw new Error(`oldText not found in ${args.path}`);
        }
        const secondIdx = before.indexOf(args.oldText, firstIdx + args.oldText.length);
        if (secondIdx !== -1) {
          throw new Error(`oldText matched multiple locations in ${args.path}; provide more context`);
        }
        const after =
          before.slice(0, firstIdx) +
          args.newText +
          before.slice(firstIdx + args.oldText.length);
        await writeFile(resolved, after, "utf8");
        const unifiedDiff = createUnifiedDiff(args.path, before, after);
        return { path: args.path, replacements: 1, unifiedDiff };
      });
      return {
        output: [{ type: "text", text: result.unifiedDiff }],
        details: result,
      };
    },
  });

  const bashTool = defineTool({
    name: "sh_exec",
    description: "Execute a shell command in the workspace subject to command guardrails (internal REPL sh.* host tool).",
    parameters: bashParams,
    callers: ["tools"],
    replay: "unsafe",
    execute: async (args, api) => {
      const workspaceDir = effectiveWorkspaceDir(options, api);
      const cwd = args.cwd ? assertPathAllowed(options, args.cwd, "exec", workspaceDir) : workspaceDir;
      const cmdDecision = guardToolCommand({
        command: args.command,
        workspaceDir,
        piHome: options.piHome,
        ...(options.role !== undefined ? { role: options.role } : {}),
      });
      if (!cmdDecision.allowed) {
        throw new Error(cmdDecision.reason ?? `Command denied (${cmdDecision.code ?? "exec"})`);
      }

      const timeoutMs = Math.round((args.timeout ?? 120) * 1000);
      if (args.backgroundAfterMs !== undefined &&
          (!Number.isInteger(args.backgroundAfterMs) || args.backgroundAfterMs < 100 ||
           args.backgroundAfterMs > 600_000 || args.backgroundAfterMs > timeoutMs)) {
        throw new Error("backgroundAfterMs must be an integer between 100 and 600000 and no greater than timeout");
      }

      if (args.background) {
        const { logPath: resolvedLogPath, logHandle } = await openSafeBackgroundLog(
          options,
          workspaceDir,
          args.logPath,
        );
        let pid: number;
        try {
          const child = spawn("/bin/bash", ["-lc", args.command], {
            cwd,
            detached: true,
            stdio: ["ignore", logHandle.fd, logHandle.fd],
          });
          pid = await new Promise<number>((resolve, reject) => {
            const onSpawn = () => {
              child.off("error", onError);
              if (typeof child.pid === "number" && child.pid > 0) {
                resolve(child.pid);
              } else {
                reject(new Error("Background process spawned without a valid PID"));
              }
            };
            const onError = (err: Error) => {
              child.off("spawn", onSpawn);
              reject(err);
            };
            child.once("spawn", onSpawn);
            child.once("error", onError);
          });
          child.unref();
        } finally {
          await logHandle.close();
        }
        const details: JsonObject = {
          pid,
          logPath: resolvedLogPath,
          log_path: resolvedLogPath,
          cmd: args.command,
        };
        return {
          output: [{ type: "text", text: `Spawned background process (pid=${pid}, log=${resolvedLogPath})` }],
          details,
        };
      }

      if (args.backgroundAfterMs !== undefined) {
        const { logPath, logHandle } = await openSafeBackgroundLog(options, workspaceDir);
        let preserveLog = false;
        let child: ReturnType<typeof spawn> | undefined;
        try {
          child = spawn("/bin/bash", ["-lc", args.command], {
            cwd, detached: true, stdio: ["ignore", logHandle.fd, logHandle.fd],
          });
          const spawned = child;
          const outcome = await new Promise<{ running: boolean; code: number }>((resolve, reject) => {
            const timer = setTimeout(() => resolve({ running: true, code: 0 }), args.backgroundAfterMs);
            spawned.once("error", (error) => { clearTimeout(timer); reject(error); });
            spawned.once("exit", (code) => { clearTimeout(timer); resolve({ running: false, code: code ?? 1 }); });
          });
          const logSize = (await logHandle.stat()).size;
          const size = Math.min(logSize, MAX_BASH_OUTPUT_BYTES);
          const buffer = Buffer.alloc(size);
          const { bytesRead } = await logHandle.read(buffer, 0, size, 0);
          const output = buffer.subarray(0, bytesRead).toString("utf8");
          if (outcome.running) {
            if (!child.pid) throw new Error("Background process spawned without a valid PID");
            child.unref();
            preserveLog = true;
            return { output: [{ type: "text", text: output }], details: {
              status: "running", backgrounded: true, pid: child.pid, logPath, output, truncated: logSize > size,
            } };
          }
          preserveLog = logSize > size;
          return { output: [{ type: "text", text: output }], details: {
            output, stderr: "", exitCode: outcome.code, backgrounded: false,
            truncated: preserveLog, ...(preserveLog ? { fullOutputPath: logPath } : {}),
          } };
        } catch (error) {
          if (child?.pid) {
            try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
          }
          throw error;
        } finally {
          await logHandle.close();
          if (!preserveLog) await rm(path.dirname(logPath), { recursive: true, force: true });
        }
      }
      let stdout = "";
      let stderr = "";
      let exitCode = 0;

      try {
        const res = await execFileAsync("/bin/bash", ["-lc", args.command], {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        });
        stdout = res.stdout;
        stderr = res.stderr;
      } catch (error) {
        const err = error as {
          code?: number | string;
          stdout?: string;
          stderr?: string;
          message?: string;
        };
        stdout = err.stdout ?? "";
        stderr = err.stderr ?? (stdout ? "" : err.message ?? "");
        exitCode = typeof err.code === "number" ? err.code : 1;
      }

      const combined = stderr ? `${stdout}${stdout && !stdout.endsWith("\n") ? "\n" : ""}${stderr}` : stdout;
      let truncated = false;
      let output = combined;
      let fullOutputPath: string | undefined;

      if (Buffer.byteLength(combined, "utf8") > MAX_BASH_OUTPUT_BYTES) {
        truncated = true;
        const spillDir = path.join(os.tmpdir(), "harsi-bash-spill");
        await mkdir(spillDir, { recursive: true });
        fullOutputPath = path.join(spillDir, `bash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
        await writeFile(fullOutputPath, combined, "utf8");
        output = Buffer.from(combined, "utf8").subarray(0, MAX_BASH_OUTPUT_BYTES).toString("utf8");
      }

      const details: JsonObject = {
        output,
        stderr,
        truncated,
        ...(fullOutputPath ? { fullOutputPath } : {}),
        exitCode,
        backgrounded: false,
      };

      return {
        output: [{ type: "text", text: output }],
        details,
      };
    },
  });

  const executeGlob = async (
    args: { pattern: string; path?: string | undefined },
    api: ToolExecutionApi,
  ) => {
    const workspaceDir = effectiveWorkspaceDir(options, api);
    const searchDir = args.path
      ? assertPathAllowed(options, args.path, "read", workspaceDir)
      : assertPathAllowed(options, ".", "read", workspaceDir);
    const { files, truncated } = await runGlobSearch(searchDir, workspaceDir, args.pattern);
    return {
      output: [{ type: "text" as const, text: files.join("\n") }],
      details: { files, truncated, count: files.length },
    };
  };

  const globTool = defineTool({
    name: "glob",
    description: "Find files matching a glob pattern without spawning a shell.",
    parameters: globParams,
    callers: ["tools"],
    replay: "safe",
    execute: executeGlob,
  });

  const findTool = defineTool({
    name: "find",
    description: "Alias for glob: find files matching a pattern without spawning a shell.",
    parameters: globParams,
    callers: ["tools"],
    replay: "safe",
    execute: executeGlob,
  });

  const grepTool = defineTool({
    name: "grep",
    description: "Search file contents using ripgrep (--json, max 200 matches) without spawning a shell.",
    parameters: grepParams,
    callers: ["tools"],
    replay: "safe",
    execute: async (args, api) => {
      const workspaceDir = effectiveWorkspaceDir(options, api);
      const searchDir = args.path
        ? assertPathAllowed(options, args.path, "read", workspaceDir)
        : assertPathAllowed(options, ".", "read", workspaceDir);
      const matches = await runGrepSearch(
        searchDir,
        workspaceDir,
        args.pattern,
        args.glob,
        args.ignoreCase ?? false,
      );
      const summary = matches.map((m) => `${m.path}:${m.line}:${m.column}: ${m.text}`).join("\n");
      return {
        output: [{ type: "text", text: summary }],
        details: { matches, count: matches.length },
      };
    },
  });

  const lsTool = defineTool({
    name: "ls",
    description: "List entries in a workspace directory.",
    parameters: lsParams,
    callers: ["tools"],
    replay: "safe",
    execute: async (args, api) => {
      const workspaceDir = effectiveWorkspaceDir(options, api);
      const targetRel = args.path ?? ".";
      const resolved = assertPathAllowed(options, targetRel, "read", workspaceDir);
      const info = await stat(resolved);
      if (!info.isDirectory()) {
        throw new Error(`Not a directory: ${targetRel}`);
      }
      const dirents = await readdir(resolved, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      const entries = dirents.map((d) => ({
        name: d.name,
        kind: d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "file",
      }));
      const text = entries.map((e) => (e.kind === "dir" ? `${e.name}/` : e.name)).join("\n");
      return {
        output: [{ type: "text", text }],
        details: { path: targetRel, entries },
      };
    },
  });

  return [mediaTool, readTool, writeTool, editTool, bashTool, globTool, findTool, grepTool, lsTool];
}
