import { type ChildProcess, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  detectSandboxBackend,
  type SandboxBackend,
} from "@harsi/guardrails";
import type { ModelProfile } from "./model-profile.js";

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const MAX_EXEC_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_UNPINNED_SNAPSHOTS = 20;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_UNIX_SOCKET_PATH_BYTES = 103;

export interface WorkerToolCallRequest {
  readonly tool: string;
  readonly qualifiedName: string;
  readonly args: Record<string, unknown>;
}

export interface ReplExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly resultRepr: string | null;
  readonly error?: string;
  readonly formattedError?: string;
  readonly cell: number;
  readonly unawaitedHint?: boolean;
}

export interface SnapshotRecord {
  readonly snapshotId: string;
  readonly entryId: string;
  readonly seq: number;
  readonly createdAt: string;
  readonly pinned: boolean;
  readonly fileName: string;
  readonly byteSize: number;
  readonly meta: Record<string, unknown>;
}

export interface RestoreResult {
  readonly restored: boolean;
  readonly snapshotId?: string;
  readonly entryId?: string;
  readonly variableCount?: number;
  readonly skipped?: readonly unknown[];
}

export interface GcResult {
  readonly spilled: readonly {
    readonly name: string;
    readonly bytes: number;
    readonly path: string;
    readonly unusedCells: number;
  }[];
  readonly spilledCount: number;
  readonly cell: number;
}

export interface WorkerConfigureParams {
  readonly modelProfile?: ModelProfile;
  readonly allowedNamespaces?: readonly string[] | null;
  readonly allowedTools?: readonly string[] | null;
  readonly guidanceDir?: string;
  readonly spillDir?: string;
  readonly wfResults?: Record<string, unknown>;
  readonly subagentResults?: Record<string, unknown>;
  readonly readOnly?: boolean;
}

export interface ReplSupervisorOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly convId: string;
  readonly modelProfile?: ModelProfile;
  readonly guidanceDir?: string;
  readonly spillDir?: string;
  readonly snapshotDir?: string;
  readonly allowedNamespaces?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly readOnly?: boolean;
  readonly networkAccess?: boolean;
  readonly noSandbox?: boolean;
  readonly pythonBin?: string;
  readonly pythonKernelRoot?: string;
  readonly defaultTimeoutMs?: number;
  readonly maxUnpinnedSnapshots?: number;
  readonly onToolCall?: (request: WorkerToolCallRequest) => Promise<unknown>;
  readonly onStreamOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
}

interface SnapshotManifest {
  seq: number;
  records: SnapshotRecord[];
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "default";
}

function resolveSocketPath(piHome: string, convId: string): string {
  const runDir = path.join(path.resolve(piHome), "run");
  const safeId = sanitizeId(convId);
  const pid = process.pid;
  const direct = path.join(runDir, `repl-${safeId}-${pid}.sock`);
  if (Buffer.byteLength(direct, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return direct;
  }
  const shortHash = createHash("sha256")
    .update(`${pid}:${convId}`)
    .digest("hex")
    .slice(0, 12);
  const hashed = path.join(runDir, `repl-${shortHash}.sock`);
  if (Buffer.byteLength(hashed, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return hashed;
  }
  return path.join("/tmp", `harsi-repl-${shortHash}.sock`);
}

function defaultPythonKernelRoot(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "..", "python"),
    path.resolve(here, "..", "..", "python"),
    path.resolve(process.cwd(), "python"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "harsi_kernel", "worker.py"))) {
      return candidate;
    }
  }
  return undefined;
}

function encodeFrame(payload: Record<string, unknown>): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  if (jsonBuf.length > MAX_FRAME_BYTES) {
    throw new Error(`Frame size ${jsonBuf.length} exceeds limit ${MAX_FRAME_BYTES}`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(jsonBuf.length, 0);
  return Buffer.concat([header, jsonBuf]);
}

function sendFrame(socket: net.Socket, payload: Record<string, unknown>): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  socket.write(encodeFrame(payload));
}

function isSystemPrefix(dirPath: string): boolean {
  const norm = path.resolve(dirPath);
  return (
    norm === "/" ||
    norm === "/usr" ||
    norm === "/bin" ||
    norm === "/sbin" ||
    norm === "/lib" ||
    norm === "/lib64"
  );
}

/**
 * Host-side supervisor managing a sandboxed Python REPL worker over an
 * HMAC-authenticated length-prefixed JSON-RPC 2.0 Unix domain socket.
 */
export class ReplSupervisor {
  private readonly options: ReplSupervisorOptions;
  private readonly piHome: string;
  private readonly workspaceDir: string;
  private readonly sockPath: string;
  private readonly guidanceDir: string;
  private readonly spillDir: string;
  private readonly snapshotDir: string;
  private readonly maxUnpinnedSnapshots: number;
  private readonly defaultTimeoutMs: number;
  private readonly pythonKernelRoot: string | undefined;

  private server: net.Server | null = null;
  private child: ChildProcess | null = null;
  private activeSocket: net.Socket | null = null;
  private sessionToken: Buffer | null = null;
  private startPromise: Promise<void> | null = null;
  private shuttingDown = false;
  private rpcSeq = 0;
  private pendingRpcs = new Map<string, PendingRpc>();
  private detectedBackend: SandboxBackend = "none";
  private activeSandboxMode: "enforced" | "disabled" = "disabled";
  private workerPidValue: number | null = null;
  private respawnCountValue = 0;
  private hasStartedOnce = false;
  private activeToolCallHandler: ((req: WorkerToolCallRequest) => Promise<unknown>) | undefined;
  private latestSnapshotId: string | null = null;
  private currentConfig: WorkerConfigureParams;
  private currentReadOnly: boolean;

  constructor(options: ReplSupervisorOptions) {
    this.options = options;
    this.piHome = path.resolve(options.piHome);
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.sockPath = resolveSocketPath(this.piHome, options.convId);
    this.guidanceDir = path.resolve(
      options.guidanceDir ?? path.join(this.piHome, "harness", "tools", "guidance"),
    );
    this.spillDir = path.resolve(
      options.spillDir ?? path.join(this.piHome, "sessions", "spill", sanitizeId(options.convId)),
    );
    this.snapshotDir = path.resolve(
      options.snapshotDir ??
        path.join(this.piHome, "sessions", "snapshots", sanitizeId(options.convId)),
    );
    this.maxUnpinnedSnapshots = options.maxUnpinnedSnapshots ?? DEFAULT_MAX_UNPINNED_SNAPSHOTS;
    this.defaultTimeoutMs = Math.min(
      options.defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      MAX_EXEC_TIMEOUT_MS,
    );
    this.pythonKernelRoot = options.pythonKernelRoot ?? defaultPythonKernelRoot();
    this.activeToolCallHandler = options.onToolCall;
    this.currentReadOnly = options.readOnly ?? true;
    this.currentConfig = {
      modelProfile: options.modelProfile ?? "frontier",
      allowedNamespaces: options.allowedNamespaces ?? null,
      allowedTools: options.allowedTools ?? null,
      guidanceDir: this.guidanceDir,
      spillDir: this.spillDir,
    };
  }

  get socketPath(): string {
    return this.sockPath;
  }

  get workerPid(): number | null {
    return this.workerPidValue;
  }

  /**
   * Send an OS signal (default `SIGKILL`) directly to the active Python worker
   * process without closing the host socket server, simulating an abrupt crash
   * for recovery verification.
   */
  killWorker(signal: NodeJS.Signals = "SIGKILL"): number | null {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return null;
    }
    const pid = child.pid ?? null;
    child.kill(signal);
    return pid;
  }

  get respawnCount(): number {
    return this.respawnCountValue;
  }

  get sandboxMode(): "enforced" | "disabled" {
    return this.activeSandboxMode;
  }

  get sandboxBackend(): SandboxBackend {
    return this.detectedBackend;
  }

  private resolvePythonBinary(): string {
    if (this.options.pythonBin) {
      return this.options.pythonBin;
    }
    const venvPython = path.join(this.piHome, "venv", "bin", "python");
    if (existsSync(venvPython)) {
      return venvPython;
    }
    const venvPython3 = path.join(this.piHome, "venv", "bin", "python3");
    if (existsSync(venvPython3)) {
      return venvPython3;
    }
    return "python3";
  }

  private collectReadOnlyPaths(pythonBin: string): string[] {
    const paths = new Set<string>();
    const venvDir = path.join(this.piHome, "venv");
    if (existsSync(venvDir)) {
      paths.add(venvDir);
    }
    if (existsSync(this.guidanceDir)) {
      paths.add(this.guidanceDir);
    }
    if (this.pythonKernelRoot && existsSync(this.pythonKernelRoot)) {
      paths.add(this.pythonKernelRoot);
    }

    // Walk symlink hops (e.g., venv/bin/python -> venv/bin/python3 -> ~/.local/share/uv/python/cpython-3.13-... -> cpython-3.13.18-...)
    // so every intermediate symlink and prefix needed inside bwrap is mounted read-only.
    const addPrefixIfNeeded = (candidateBin: string) => {
      const prefix = path.dirname(path.dirname(candidateBin));
      if (!isSystemPrefix(prefix) && existsSync(prefix)) {
        paths.add(prefix);
      }
      if (prefix.includes(".local/share/uv/python")) {
        const uvPythonRoot = prefix.slice(
          0,
          prefix.indexOf(".local/share/uv/python") + ".local/share/uv/python".length,
        );
        if (existsSync(uvPythonRoot)) {
          paths.add(uvPythonRoot);
        }
      }
    };

    try {
      let current = path.isAbsolute(pythonBin) || pythonBin.includes(path.sep)
        ? path.resolve(pythonBin)
        : pythonBin;
      if (path.isAbsolute(current)) {
        addPrefixIfNeeded(current);
        for (let hop = 0; hop < 16; hop += 1) {
          const st = lstatSync(current);
          if (!st.isSymbolicLink()) {
            break;
          }
          const rawTarget = readlinkSync(current);
          current = path.isAbsolute(rawTarget)
            ? rawTarget
            : path.resolve(path.dirname(current), rawTarget);
          addPrefixIfNeeded(current);
        }
      }
      const resolvedBin = realpathSync(pythonBin);
      addPrefixIfNeeded(resolvedBin);
    } catch {
      // Ignore if pythonBin is resolved via PATH (e.g. "python3")
    }
    return [...paths];
  }

  async start(): Promise<void> {
    if (this.shuttingDown) {
      throw new Error("ReplSupervisor has been shut down");
    }
    if (this.activeSocket && !this.activeSocket.destroyed && this.isChildAlive()) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnAndConnect().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private isChildAlive(): boolean {
    return (
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.killed
    );
  }

  private async ensureRunning(): Promise<void> {
    if (this.activeSocket && !this.activeSocket.destroyed && this.isChildAlive()) {
      return;
    }
    await this.start();
  }

  private async spawnAndConnect(): Promise<void> {
    const isRespawn = this.hasStartedOnce;
    await mkdir(path.dirname(this.sockPath), { recursive: true });
    await mkdir(this.guidanceDir, { recursive: true });
    await mkdir(this.spillDir, { recursive: true });
    await mkdir(this.snapshotDir, { recursive: true });
    await mkdir(path.join(this.piHome, "credentials"), { recursive: true });

    await this.stopWorkerOnly();

    if (!this.server) {
      await rm(this.sockPath, { force: true });
      this.server = await this.createSocketServer();
    }

    const token = randomBytes(32);
    this.sessionToken = token;

    const pythonBin = this.resolvePythonBinary();
    const workerArgs = [
      "-m",
      "harsi_kernel.worker",
      "--socket",
      this.sockPath,
      "--guidance-dir",
      this.guidanceDir,
      "--spill-dir",
      this.spillDir,
      "--conv-id",
      this.options.convId,
      "--model-profile",
      this.currentConfig.modelProfile ?? "frontier",
    ];
    if (this.currentConfig.allowedNamespaces && this.currentConfig.allowedNamespaces.length > 0) {
      workerArgs.push("--allowed-namespaces", this.currentConfig.allowedNamespaces.join(","));
    }
    if (this.currentConfig.allowedTools && this.currentConfig.allowedTools.length > 0) {
      workerArgs.push("--allowed-tools", this.currentConfig.allowedTools.join(","));
    }

    const pythonCmd = [pythonBin, ...workerArgs];
    const readOnly = this.currentReadOnly;
    const networkAccess = this.options.networkAccess ?? false;
    const extraRoPaths = this.collectReadOnlyPaths(pythonBin);
    const extraRwPaths = [this.spillDir];

    let spawnCmd = pythonBin;
    let spawnArgs = workerArgs;

    if (this.options.noSandbox) {
      this.detectedBackend = "none";
      this.activeSandboxMode = "disabled";
    } else {
      const backend = await detectSandboxBackend();
      this.detectedBackend = backend;
      if (backend === "bwrap") {
        this.activeSandboxMode = "enforced";
        spawnCmd = "bwrap";
        spawnArgs = buildBwrapArgs({
          piHome: this.piHome,
          workspaceDir: this.workspaceDir,
          readOnly,
          networkAccess,
          replSocketPath: this.sockPath,
          extraReadOnlyPaths: extraRoPaths,
          extraWritablePaths: extraRwPaths,
          command: pythonCmd,
        });
      } else if (backend === "sandbox-exec") {
        this.activeSandboxMode = "enforced";
        const profile = buildSeatbeltProfile({
          piHome: this.piHome,
          workspaceDir: this.workspaceDir,
          readOnly,
          networkAccess,
          replSocketPath: this.sockPath,
          extraReadOnlyPaths: extraRoPaths,
          extraWritablePaths: extraRwPaths,
        });
        spawnCmd = "sandbox-exec";
        spawnArgs = ["-p", profile, "--", ...pythonCmd];
      } else {
        throw new Error(
          "No supported OS sandbox backend (bwrap / sandbox-exec) detected. Pass noSandbox: true to opt out explicitly.",
        );
      }
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.pythonKernelRoot) {
      env.PYTHONPATH = env.PYTHONPATH
        ? `${this.pythonKernelRoot}${path.delimiter}${env.PYTHONPATH}`
        : this.pythonKernelRoot;
    }

    const authenticatedPromise = this.waitForAuthenticatedWorker();

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: this.workspaceDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.workerPidValue = child.pid ?? null;

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrTail = `${stderrTail}${text}`.slice(-4096);
      this.options.onStreamOutput?.({ stream: "stderr", text });
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.options.onStreamOutput?.({ stream: "stdout", text });
    });

    child.once("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.workerPidValue = null;
      }
      this.failAllPendingRpcs(
        new Error(`REPL worker exited unexpectedly (code=${code}, signal=${signal})`),
      );
      if (this.activeSocket && !this.activeSocket.destroyed) {
        this.activeSocket.destroy();
      }
      this.activeSocket = null;
    });

    const spawnErrorPromise = new Promise<never>((_, reject) => {
      child.once("error", (err) => reject(err));
      child.once("exit", (code, signal) => {
        if (!this.activeSocket) {
          reject(
            new Error(
              `REPL worker exited before handshake (code=${code}, signal=${signal}): ${stderrTail.trim()}`,
            ),
          );
        }
      });
    });

    // Deliver 32-byte CSPRNG session token exclusively via stdin.
    child.stdin.write(`${token.toString("hex")}\n`);
    child.stdin.end();

    await Promise.race([authenticatedPromise, spawnErrorPromise]);

    this.hasStartedOnce = true;
    if (isRespawn) {
      this.respawnCountValue += 1;
      await this.restoreLatestOnRespawn();
      if (this.currentConfig.wfResults || this.currentConfig.subagentResults) {
        await this.callRpc("configure", {
          ...(this.currentConfig.wfResults ? { wfResults: this.currentConfig.wfResults } : {}),
          ...(this.currentConfig.subagentResults
            ? { subagentResults: this.currentConfig.subagentResults }
            : {}),
        });
      }
    } else if (this.currentConfig.wfResults || this.currentConfig.subagentResults) {
      await this.callRpc("configure", {
        ...(this.currentConfig.wfResults ? { wfResults: this.currentConfig.wfResults } : {}),
        ...(this.currentConfig.subagentResults
          ? { subagentResults: this.currentConfig.subagentResults }
          : {}),
      });
    }
  }

  private workerAuthenticatedResolve: (() => void) | null = null;
  private workerAuthenticatedReject: ((err: Error) => void) | null = null;

  private waitForAuthenticatedWorker(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.workerAuthenticatedResolve = null;
        this.workerAuthenticatedReject = null;
        reject(new Error("Timed out waiting for REPL worker HMAC handshake"));
      }, HANDSHAKE_TIMEOUT_MS);

      this.workerAuthenticatedResolve = () => {
        clearTimeout(timer);
        this.workerAuthenticatedResolve = null;
        this.workerAuthenticatedReject = null;
        resolve();
      };
      this.workerAuthenticatedReject = (err: Error) => {
        clearTimeout(timer);
        this.workerAuthenticatedResolve = null;
        this.workerAuthenticatedReject = null;
        reject(err);
      };
    });
  }

  private async createSocketServer(): Promise<net.Server> {
    const server = net.createServer((socket) => {
      this.handleIncomingSocket(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.sockPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(this.sockPath, 0o600);
    return server;
  }

  private handleIncomingSocket(socket: net.Socket): void {
    const token = this.sessionToken;
    if (!token) {
      socket.destroy();
      return;
    }

    const hostNonce = randomBytes(32).toString("hex");
    let authenticated = false;
    let buffer: Buffer = Buffer.alloc(0);

    const handshakeTimer = setTimeout(() => {
      if (!authenticated) {
        sendFrame(socket, { type: "auth_error", error: "Handshake timeout" });
        socket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);

    sendFrame(socket, { type: "hello", hostNonce });

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const frameLen = buffer.readUInt32BE(0);
        if (frameLen > MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        if (buffer.length < 4 + frameLen) {
          break;
        }
        const rawFrame = buffer.subarray(4, 4 + frameLen).toString("utf8");
        buffer = buffer.subarray(4 + frameLen);

        let message: Record<string, unknown>;
        try {
          message = JSON.parse(rawFrame) as Record<string, unknown>;
        } catch {
          socket.destroy();
          return;
        }

        if (!authenticated) {
          clearTimeout(handshakeTimer);
          const ok = this.verifyWorkerAuth(token, hostNonce, message);
          if (!ok || (this.activeSocket && !this.activeSocket.destroyed)) {
            sendFrame(socket, { type: "auth_error", error: "Unauthorized" });
            socket.destroy();
            return;
          }
          authenticated = true;
          this.activeSocket = socket;
          const workerNonce = String(message.workerNonce);
          const hostMsg = `harsi-repl-v1:host:${hostNonce}:${workerNonce}`;
          const hostHmac = createHmac("sha256", token).update(hostMsg, "utf8").digest("hex");
          sendFrame(socket, { type: "auth_ok", hmac: hostHmac });
          this.workerAuthenticatedResolve?.();
        } else {
          this.handleRpcMessage(socket, message);
        }
      }
    });

    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      if (this.activeSocket === socket) {
        this.activeSocket = null;
        this.failAllPendingRpcs(new Error("REPL socket closed"));
      }
    });

    socket.on("error", () => {
      clearTimeout(handshakeTimer);
      if (this.activeSocket === socket) {
        this.activeSocket = null;
      }
    });
  }

  private verifyWorkerAuth(
    token: Buffer,
    hostNonce: string,
    message: Record<string, unknown>,
  ): boolean {
    if (message.type !== "auth") {
      return false;
    }
    const workerNonce = message.workerNonce;
    const providedHex = message.hmac;
    if (typeof workerNonce !== "string" || typeof providedHex !== "string") {
      return false;
    }
    if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
      return false;
    }
    const expected = createHmac("sha256", token)
      .update(`harsi-repl-v1:worker:${hostNonce}:${workerNonce}`, "utf8")
      .digest();
    const provided = Buffer.from(providedHex, "hex");
    return provided.length === expected.length && timingSafeEqual(expected, provided);
  }

  private handleRpcMessage(socket: net.Socket, message: Record<string, unknown>): void {
    const id = message.id;
    const method = message.method;

    // Host-initiated RPC response
    if (typeof id === "string" && method === undefined && this.pendingRpcs.has(id)) {
      const pending = this.pendingRpcs.get(id)!;
      this.pendingRpcs.delete(id);
      if (message.error && typeof message.error === "object") {
        const errObj = message.error as { message?: string };
        pending.reject(new Error(errObj.message ?? "REPL RPC error"));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Worker-initiated notification
    if (method === "stream_output") {
      const params = (message.params ?? {}) as { stream?: string; text?: string };
      const stream = params.stream === "stderr" ? "stderr" : "stdout";
      if (typeof params.text === "string") {
        this.options.onStreamOutput?.({ stream, text: params.text });
      }
      return;
    }

    // Worker-initiated tool_call request
    if (typeof id === "string" && method === "tool_call") {
      const params = (message.params ?? {}) as {
        tool?: string;
        qualifiedName?: string;
        args?: Record<string, unknown>;
      };
      const req: WorkerToolCallRequest = {
        tool: String(params.tool ?? ""),
        qualifiedName: String(params.qualifiedName ?? params.tool ?? ""),
        args: (params.args ?? {}) as Record<string, unknown>,
      };
      void this.dispatchToolCall(socket, id, req);
    }
  }

  private async dispatchToolCall(
    socket: net.Socket,
    id: string,
    req: WorkerToolCallRequest,
  ): Promise<void> {
    if (!this.isToolPermitted(req.qualifiedName)) {
      sendFrame(socket, {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32001,
          message: `Tool '${req.qualifiedName}' is not permitted for the current role.`,
        },
      });
      return;
    }

    const handler = this.activeToolCallHandler;
    if (!handler) {
      sendFrame(socket, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `No host tool handler registered for ${req.qualifiedName}` },
      });
      return;
    }

    try {
      const result = await handler(req);
      sendFrame(socket, { jsonrpc: "2.0", id, result });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      sendFrame(socket, {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: errMsg },
      });
    }
  }

  get readOnly(): boolean { return this.currentReadOnly; }

  isToolPermitted(qualifiedName: string): boolean {
    const ns = qualifiedName.split(".", 1)[0] ?? "";
    const allowedNs = this.currentConfig.allowedNamespaces;
    if (allowedNs && !allowedNs.includes(ns)) {
      return false;
    }
    const allowedTools = this.currentConfig.allowedTools;
    if (allowedTools && !allowedTools.includes(qualifiedName) && !allowedTools.includes(`${ns}.*`)) {
      return false;
    }
    return true;
  }

  private failAllPendingRpcs(error: Error): void {
    for (const [id, pending] of this.pendingRpcs) {
      this.pendingRpcs.delete(id);
      pending.reject(error);
    }
  }

  private async callRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const socket = this.activeSocket;
    if (!socket || socket.destroyed) {
      throw new Error("REPL worker socket is not connected");
    }
    const id = `host_${++this.rpcSeq}`;
    return new Promise<unknown>((resolve, reject) => {
      this.pendingRpcs.set(id, { resolve, reject });
      sendFrame(socket, { jsonrpc: "2.0", id, method, params });
    });
  }

  async configure(patch: WorkerConfigureParams): Promise<void> {
    const mergedWfResults =
      patch.wfResults || this.currentConfig.wfResults
        ? {
            ...(this.currentConfig.wfResults ?? {}),
            ...(patch.wfResults ?? {}),
          }
        : undefined;
    const mergedSubagentResults =
      patch.subagentResults || this.currentConfig.subagentResults
        ? {
            ...(this.currentConfig.subagentResults ?? {}),
            ...(patch.subagentResults ?? {}),
          }
        : undefined;
    const { readOnly: nextReadOnly, ...rpcPatch } = patch;
    this.currentConfig = {
      ...this.currentConfig,
      ...rpcPatch,
      ...(mergedWfResults !== undefined ? { wfResults: mergedWfResults } : {}),
      ...(mergedSubagentResults !== undefined
        ? { subagentResults: mergedSubagentResults }
        : {}),
    };
    const readOnlyChanged =
      nextReadOnly !== undefined && nextReadOnly !== this.currentReadOnly;
    if (readOnlyChanged) {
      this.currentReadOnly = nextReadOnly;
    }

    if (this.activeSocket && !this.activeSocket.destroyed && this.isChildAlive()) {
      if (readOnlyChanged) {
        await this.snapshot({ entryId: "role-sandbox-reconfigure" }).catch(() => undefined);
        await this.stopWorkerOnly();
        await this.start();
        return;
      }
      if (Object.keys(rpcPatch).length > 0) {
        await this.callRpc("configure", { ...rpcPatch });
      }
    }
  }

  async exec(
    code: string,
    execOptions?: {
      readonly timeoutMs?: number;
      readonly onToolCall?: (req: WorkerToolCallRequest) => Promise<unknown>;
    },
  ): Promise<ReplExecResult> {
    await this.ensureRunning();
    const prevHandler = this.activeToolCallHandler;
    if (execOptions?.onToolCall) {
      this.activeToolCallHandler = execOptions.onToolCall;
    }

    const timeoutMs = Math.max(
      100,
      Math.min(execOptions?.timeoutMs ?? this.defaultTimeoutMs, MAX_EXEC_TIMEOUT_MS),
    );

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const execPromise = this.callRpc("exec", { code }).then((res) => {
        const raw = (res ?? {}) as Record<string, unknown>;
        const rawErr = raw.error;
        let errorStr: string | undefined;
        let formattedError: string | undefined;
        if (typeof rawErr === "string") {
          errorStr = rawErr;
          formattedError =
            typeof raw.formattedError === "string" ? raw.formattedError : rawErr;
        } else if (rawErr && typeof rawErr === "object") {
          const errObj = rawErr as {
            name?: string;
            message?: string;
            traceback?: string;
          };
          errorStr = errObj.message ?? errObj.name ?? "Python execution error";
          formattedError = errObj.traceback ?? errorStr;
        }
        const ok = raw.ok !== undefined ? Boolean(raw.ok) : errorStr === undefined;
        const resultRepr =
          raw.resultRepr !== undefined
            ? (raw.resultRepr as string | null)
            : raw.result !== undefined
              ? (raw.result as string | null)
              : null;
        return {
          ok,
          stdout: typeof raw.stdout === "string" ? raw.stdout : "",
          stderr: typeof raw.stderr === "string" ? raw.stderr : "",
          truncated: Boolean(raw.truncated),
          resultRepr,
          ...(errorStr !== undefined ? { error: errorStr } : {}),
          ...(formattedError !== undefined ? { formattedError } : {}),
          cell: typeof raw.cell === "number" ? raw.cell : 0,
          ...(raw.unawaitedHint !== undefined
            ? { unawaitedHint: Boolean(raw.unawaitedHint) }
            : {}),
        } satisfies ReplExecResult;
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          void this.interrupt().catch(() => undefined);
          reject(new Error(`repl_exec timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      return await Promise.race([execPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      this.activeToolCallHandler = prevHandler;
    }
  }

  async interrupt(): Promise<{ interrupted: boolean }> {
    if (!this.activeSocket || this.activeSocket.destroyed) {
      return { interrupted: false };
    }
    const res = (await this.callRpc("interrupt", {})) as { interrupted?: boolean };
    return { interrupted: Boolean(res?.interrupted) };
  }

  private manifestPath(): string {
    return path.join(this.snapshotDir, "manifest.json");
  }

  private async loadManifest(): Promise<SnapshotManifest> {
    try {
      const raw = await readFile(this.manifestPath(), "utf8");
      const parsed = JSON.parse(raw) as SnapshotManifest;
      if (Array.isArray(parsed.records)) {
        return parsed;
      }
    } catch {
      // No manifest yet
    }
    return { seq: 0, records: [] };
  }

  private async saveManifest(manifest: SnapshotManifest): Promise<void> {
    await mkdir(this.snapshotDir, { recursive: true });
    await writeFile(this.manifestPath(), JSON.stringify(manifest, null, 2), "utf8");
  }

  async snapshot(options?: {
    readonly entryId?: string;
    readonly pinned?: boolean;
  }): Promise<SnapshotRecord> {
    await this.ensureRunning();
    const raw = (await this.callRpc("snapshot", {})) as {
      data?: string;
      snapshotB64?: string;
      byteSize?: number;
      meta?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    };
    const manifest = await this.loadManifest();
    manifest.seq += 1;
    const seq = manifest.seq;
    const entryId = options?.entryId ?? `turn-${seq}`;
    const snapshotId = `snap-${seq}-${sanitizeId(entryId)}`;
    const fileName = `${String(seq).padStart(6, "0")}-${sanitizeId(entryId)}.snap`;
    const filePath = path.join(this.snapshotDir, fileName);

    const b64 = raw.data ?? raw.snapshotB64 ?? "";
    const buf = Buffer.from(b64, "base64");
    await mkdir(this.snapshotDir, { recursive: true });
    await writeFile(filePath, buf);

    const record: SnapshotRecord = {
      snapshotId,
      entryId,
      seq,
      createdAt: new Date().toISOString(),
      pinned: options?.pinned ?? false,
      fileName,
      byteSize: buf.byteLength,
      meta: raw.meta ?? raw.metadata ?? {},
    };
    manifest.records.push(record);
    this.latestSnapshotId = snapshotId;

    // Enforce retention: newest `maxUnpinnedSnapshots` unpinned + all pinned.
    const unpinned = manifest.records.filter((r) => !r.pinned);
    if (unpinned.length > this.maxUnpinnedSnapshots) {
      const toDelete = unpinned.slice(0, unpinned.length - this.maxUnpinnedSnapshots);
      const deleteIds = new Set(toDelete.map((r) => r.snapshotId));
      for (const dead of toDelete) {
        await rm(path.join(this.snapshotDir, dead.fileName), { force: true });
      }
      manifest.records = manifest.records.filter((r) => !deleteIds.has(r.snapshotId));
    }

    await this.saveManifest(manifest);
    return record;
  }

  async listSnapshots(): Promise<readonly SnapshotRecord[]> {
    const manifest = await this.loadManifest();
    return manifest.records;
  }

  async pinSnapshot(snapshotId: string): Promise<boolean> {
    const manifest = await this.loadManifest();
    let updated = false;
    manifest.records = manifest.records.map((rec) => {
      if (rec.snapshotId === snapshotId) {
        updated = true;
        return { ...rec, pinned: true };
      }
      return rec;
    });
    if (updated) {
      await this.saveManifest(manifest);
    }
    return updated;
  }

  async restore(snapshotId: string): Promise<RestoreResult> {
    await this.ensureRunning();
    const manifest = await this.loadManifest();
    const record = manifest.records.find((r) => r.snapshotId === snapshotId);
    if (!record) {
      return { restored: false };
    }
    const buf = await readFile(path.join(this.snapshotDir, record.fileName));
    const b64 = buf.toString("base64");
    const res = (await this.callRpc("restore", { data: b64, snapshotB64: b64 })) as {
      restored?: boolean | readonly string[];
      variableCount?: number;
      skipped?: readonly unknown[];
    };
    this.latestSnapshotId = record.snapshotId;
    const restoredBool = Array.isArray(res?.restored) ? true : Boolean(res?.restored);
    const variableCount =
      res?.variableCount !== undefined
        ? res.variableCount
        : Array.isArray(res?.restored)
          ? res.restored.length
          : undefined;
    return {
      restored: restoredBool,
      snapshotId: record.snapshotId,
      entryId: record.entryId,
      ...(variableCount !== undefined ? { variableCount } : {}),
      ...(res?.skipped !== undefined ? { skipped: res.skipped } : {}),
    };
  }

  async restoreNearest(
    targetEntryId: string,
    ancestorEntryIdsNewestFirst?: readonly string[],
  ): Promise<RestoreResult> {
    const manifest = await this.loadManifest();
    const byEntry = new Map<string, SnapshotRecord>();
    for (const rec of manifest.records) {
      byEntry.set(rec.entryId, rec);
    }

    const candidates = [targetEntryId, ...(ancestorEntryIdsNewestFirst ?? [])];
    for (const candidate of candidates) {
      const hit = byEntry.get(candidate);
      if (hit) {
        return this.restore(hit.snapshotId);
      }
    }
    return { restored: false };
  }

  private async restoreLatestOnRespawn(): Promise<void> {
    const manifest = await this.loadManifest();
    const target =
      (this.latestSnapshotId
        ? manifest.records.find((r) => r.snapshotId === this.latestSnapshotId)
        : undefined) ?? manifest.records[manifest.records.length - 1];
    if (!target) {
      return;
    }
    const buf = await readFile(path.join(this.snapshotDir, target.fileName));
    const b64 = buf.toString("base64");
    await this.callRpc("restore", { data: b64, snapshotB64: b64 });
  }

  async gc(options?: { readonly minAgeCells?: number; readonly minBytes?: number }): Promise<GcResult> {
    await this.ensureRunning();
    const minAgeCells = options?.minAgeCells ?? 5;
    const minBytes = options?.minBytes ?? 256 * 1024;
    const res = (await this.callRpc("gc", {
      min_age_cells: minAgeCells,
      min_bytes: minBytes,
      unusedTurns: minAgeCells,
      maxBytes: minBytes,
    })) as GcResult;
    return res;
  }

  private async stopWorkerOnly(): Promise<void> {
    this.failAllPendingRpcs(new Error("REPL worker stopping"));
    if (this.activeSocket && !this.activeSocket.destroyed) {
      this.activeSocket.destroy();
    }
    this.activeSocket = null;
    if (this.child) {
      const child = this.child;
      this.child = null;
      this.workerPidValue = null;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_500);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.stopWorkerOnly();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    try {
      await unlink(this.sockPath);
    } catch {
      // Ignore missing socket
    }
  }
}
