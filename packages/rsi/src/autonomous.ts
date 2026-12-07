import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type Context,
  type ConversationId,
  GoalDoc,
  type Harness,
} from "@harsi/core";
import { guardToolCommand } from "@harsi/guardrails";
import { type CanaryMonitor } from "./canary.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_AUTONOMOUS_ITERATIONS = 5 as const;
export const DEFAULT_MAX_HEARTBEAT_TICKS = 10 as const;

export interface GateCheckResult {
  readonly command: string;
  readonly treeHash: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cacheHit: boolean;
  readonly ranAt: number;
}

export interface AutonomousRunOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly gateCommand: string;
  readonly goal?: string;
  readonly maxIterations?: number;
  readonly role?: string;
  readonly canary?: CanaryMonitor;
  readonly isPaused?: () => boolean;
  readonly harness?: Harness;
  readonly conversationId?: ConversationId;
  readonly context?: Context;
  readonly onIteration: (ctx: {
    readonly iteration: number;
    readonly treeHash: string;
    readonly goal: string;
    readonly lastGateResult: GateCheckResult | null;
  }) => Promise<{ readonly done?: boolean; readonly summary?: string }>;
  readonly runCommand?: (
    command: string,
    cwd: string,
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

export interface AutonomousRunResult {
  readonly stopReason: "gate_passed" | "max_iterations" | "rsi_paused" | "guard_blocked";
  readonly iterationsExecuted: number;
  readonly gateEvaluations: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly lastTreeHash: string;
  readonly lastGateResult: GateCheckResult | null;
  readonly error?: string;
}

export interface HeartbeatSchedulerOptions {
  readonly intervalMs: number;
  readonly maxTicks?: number;
  readonly isPaused?: () => boolean;
  readonly onTick: (tickNumber: number) => Promise<boolean | void> | boolean | void;
}

export type ParsedAutonomousCommand =
  | { readonly kind: "goal_set"; readonly goal: string }
  | { readonly kind: "goal_clear" }
  | { readonly kind: "goal_status" }
  | { readonly kind: "heartbeat_start"; readonly intervalMs?: number; readonly maxTicks?: number }
  | { readonly kind: "heartbeat_stop" }
  | { readonly kind: "heartbeat_status" }
  | {
      readonly kind: "autonomous_run";
      readonly gateCommand: string;
      readonly maxIterations: number;
    };

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir });
    return true;
  } catch {
    return false;
  }
}

async function computeDirectoryDigestFallback(dir: string): Promise<string> {
  const hash = createHash("sha256");

  async function walk(current: string, relPrefix: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`);
        await walk(abs, rel);
      } else if (entry.isFile()) {
        const bytes = await readFile(abs);
        hash.update(`F:${rel}:${bytes.length}\n`);
        hash.update(bytes);
      }
    }
  }

  await walk(dir, "");
  return hash.digest("hex");
}

/**
 * Compute a Git tree hash (`git write-tree`) representing the current workspace state
 * (including unstaged/untracked changes via a temporary `GIT_INDEX_FILE` so `.git/index`
 * is never mutated).
 */
export async function computeWorkspaceTreeHash(workspaceDir: string): Promise<string> {
  const resolved = path.resolve(workspaceDir);
  if (!(await isGitRepo(resolved))) {
    return computeDirectoryDigestFallback(resolved);
  }

  const tmpIndex = path.join(
    os.tmpdir(),
    `harsi-tree-idx-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  const gitDirIndex = path.join(resolved, ".git", "index");

  try {
    await mkdir(path.dirname(tmpIndex), { recursive: true });
    await copyFile(gitDirIndex, tmpIndex).catch(() => undefined);
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    await execFileAsync("git", ["add", "-A"], { cwd: resolved, env });
    const { stdout } = await execFileAsync("git", ["write-tree"], {
      cwd: resolved,
      env,
    });
    return stdout.trim();
  } finally {
    await rm(tmpIndex, { force: true }).catch(() => undefined);
  }
}

async function defaultExecuteShellCommand(
  command: string,
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-lc", command], {
      cwd,
      timeout: 60_000,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const execErr = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    return {
      exitCode,
      stdout: execErr.stdout ?? "",
      stderr: execErr.stderr ?? execErr.message ?? "Command failed",
    };
  }
}

/**
 * Caches verification gate command outcomes by `(treeHash, gateCommand)` so unchanged
 * workspace trees reuse cached gate results without spawning duplicate gate commands.
 */
export class GateResultCache {
  private readonly entries = new Map<string, GateCheckResult>();

  private keyFor(treeHash: string, command: string): string {
    return `${treeHash}::${command}`;
  }

  get(treeHash: string, command: string): GateCheckResult | undefined {
    return this.entries.get(this.keyFor(treeHash, command));
  }

  set(result: GateCheckResult): void {
    this.entries.set(this.keyFor(result.treeHash, result.command), result);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}

async function updateGoalDocument(
  harness: Harness | undefined,
  convId: ConversationId | undefined,
  context: Context | undefined,
  activeGoal: string | null,
  status: "idle" | "active" | "completed" | "blocked",
): Promise<void> {
  if (!harness || convId === undefined || !context) {
    return;
  }
  const conv = await harness.conversation(convId, context);
  if (!conv) {
    return;
  }
  await conv.commit(async (tx) => {
    const doc = await tx.doc(GoalDoc, convId);
    doc.activeGoal = activeGoal;
    doc.status = status;
    doc.updatedAt = Date.now();
    return undefined;
  }, context);
}

/**
 * Evaluate a verification gate command guarded by `guardToolCommand()` and cached
 * by `git write-tree` hash.
 */
export async function evaluateGuardedGate(params: {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly gateCommand: string;
  readonly role?: string;
  readonly cache: GateResultCache;
  readonly runCommand?: AutonomousRunOptions["runCommand"];
}): Promise<
  | { readonly blocked: true; readonly reason: string }
  | { readonly blocked: false; readonly result: GateCheckResult }
> {
  const guard = guardToolCommand({
    command: params.gateCommand,
    workspaceDir: params.workspaceDir,
    piHome: params.piHome,
    ...(params.role !== undefined ? { role: params.role } : {}),
  });
  if (!guard.allowed) {
    return {
      blocked: true,
      reason: guard.reason ?? `Gate command blocked (${guard.code ?? "POLICY_DENIED"})`,
    };
  }

  const treeHash = await computeWorkspaceTreeHash(params.workspaceDir);
  const existing = params.cache.get(treeHash, params.gateCommand);
  if (existing) {
    return {
      blocked: false,
      result: {
        ...existing,
        cacheHit: true,
      },
    };
  }

  const runner = params.runCommand ?? defaultExecuteShellCommand;
  const execRes = await runner(params.gateCommand, params.workspaceDir);
  const result: GateCheckResult = {
    command: params.gateCommand,
    treeHash,
    passed: execRes.exitCode === 0,
    exitCode: execRes.exitCode,
    stdout: execRes.stdout,
    stderr: execRes.stderr,
    cacheHit: false,
    ranAt: Date.now(),
  };
  params.cache.set(result);
  return { blocked: false, result };
}

/**
 * Bounded autonomous execution loop (`/autonomous --gate "<cmd>"`) enforcing:
 * - `guardToolCommand()` on the gate command
 * - `git write-tree` hash caching across iterations
 * - `maxIterations` and `rsiPaused` stop gates
 */
export async function runAutonomousLoop(
  options: AutonomousRunOptions,
  cache: GateResultCache = new GateResultCache(),
): Promise<AutonomousRunResult> {
  const maxIterations = Math.max(
    1,
    options.maxIterations ?? DEFAULT_MAX_AUTONOMOUS_ITERATIONS,
  );
  const goal = options.goal ?? options.gateCommand;
  const checkPaused = (): boolean =>
    Boolean(options.isPaused?.() || options.canary?.isRsiPaused());

  await updateGoalDocument(
    options.harness,
    options.conversationId,
    options.context,
    goal,
    "active",
  );

  let iterationsExecuted = 0;
  let gateEvaluations = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let lastGateResult: GateCheckResult | null = null;
  let lastTreeHash = await computeWorkspaceTreeHash(options.workspaceDir);

  const checkGate = async (): Promise<
    | { readonly stopReason: "guard_blocked"; readonly error: string }
    | { readonly passed: boolean; readonly result: GateCheckResult }
  > => {
    const evalRes = await evaluateGuardedGate({
      piHome: options.piHome,
      workspaceDir: options.workspaceDir,
      gateCommand: options.gateCommand,
      ...(options.role !== undefined ? { role: options.role } : {}),
      cache,
      ...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
    });
    if (evalRes.blocked) {
      return { stopReason: "guard_blocked", error: evalRes.reason };
    }
    gateEvaluations += 1;
    if (evalRes.result.cacheHit) {
      cacheHits += 1;
    } else {
      cacheMisses += 1;
    }
    lastGateResult = evalRes.result;
    lastTreeHash = evalRes.result.treeHash;
    return { passed: evalRes.result.passed, result: evalRes.result };
  };

  for (let i = 0; i < maxIterations; i += 1) {
    if (checkPaused()) {
      await updateGoalDocument(
        options.harness,
        options.conversationId,
        options.context,
        goal,
        "blocked",
      );
      return {
        stopReason: "rsi_paused",
        iterationsExecuted,
        gateEvaluations,
        cacheHits,
        cacheMisses,
        lastTreeHash,
        lastGateResult,
      };
    }

    const preGate = await checkGate();
    if ("stopReason" in preGate) {
      await updateGoalDocument(
        options.harness,
        options.conversationId,
        options.context,
        goal,
        "blocked",
      );
      return {
        stopReason: "guard_blocked",
        iterationsExecuted,
        gateEvaluations,
        cacheHits,
        cacheMisses,
        lastTreeHash,
        lastGateResult,
        error: preGate.error,
      };
    }
    if (preGate.passed) {
      await updateGoalDocument(
        options.harness,
        options.conversationId,
        options.context,
        goal,
        "completed",
      );
      return {
        stopReason: "gate_passed",
        iterationsExecuted,
        gateEvaluations,
        cacheHits,
        cacheMisses,
        lastTreeHash,
        lastGateResult,
      };
    }

    iterationsExecuted += 1;
    const stepResult = await options.onIteration({
      iteration: i + 1,
      treeHash: lastTreeHash,
      goal,
      lastGateResult,
    });

    if (checkPaused()) {
      await updateGoalDocument(
        options.harness,
        options.conversationId,
        options.context,
        goal,
        "blocked",
      );
      return {
        stopReason: "rsi_paused",
        iterationsExecuted,
        gateEvaluations,
        cacheHits,
        cacheMisses,
        lastTreeHash,
        lastGateResult,
      };
    }

    const postGate = await checkGate();
    if ("stopReason" in postGate) {
      await updateGoalDocument(
        options.harness,
        options.conversationId,
        options.context,
        goal,
        "blocked",
      );
      return {
        stopReason: "guard_blocked",
        iterationsExecuted,
        gateEvaluations,
        cacheHits,
        cacheMisses,
        lastTreeHash,
        lastGateResult,
        error: postGate.error,
      };
    }
    if (postGate.passed || stepResult.done) {
      if (postGate.passed) {
        await updateGoalDocument(
          options.harness,
          options.conversationId,
          options.context,
          goal,
          "completed",
        );
        return {
          stopReason: "gate_passed",
          iterationsExecuted,
          gateEvaluations,
          cacheHits,
          cacheMisses,
          lastTreeHash,
          lastGateResult,
        };
      }
    }
  }

  await updateGoalDocument(
    options.harness,
    options.conversationId,
    options.context,
    goal,
    "blocked",
  );
  return {
    stopReason: "max_iterations",
    iterationsExecuted,
    gateEvaluations,
    cacheHits,
    cacheMisses,
    lastTreeHash,
    lastGateResult,
  };
}

/**
 * Bounded periodic heartbeat scheduler (`/heartbeat`) that stops automatically on
 * `maxTicks`, `stop()`, or when `isPaused()` returns true.
 */
export class HeartbeatScheduler {
  readonly intervalMs: number;
  readonly maxTicks: number;
  private readonly isPaused?: () => boolean;
  private readonly onTick: HeartbeatSchedulerOptions["onTick"];
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private tickCount = 0;

  constructor(options: HeartbeatSchedulerOptions) {
    this.intervalMs = Math.max(10, options.intervalMs);
    this.maxTicks = Math.max(1, options.maxTicks ?? DEFAULT_MAX_HEARTBEAT_TICKS);
    if (options.isPaused !== undefined) {
      this.isPaused = options.isPaused;
    }
    this.onTick = options.onTick;
  }

  isRunning(): boolean {
    return this.running;
  }

  getTickCount(): number {
    return this.tickCount;
  }

  async triggerOnce(): Promise<boolean> {
    if (this.isPaused?.() || this.tickCount >= this.maxTicks) {
      this.stop();
      return false;
    }
    this.tickCount += 1;
    const keepGoing = await this.onTick(this.tickCount);
    if (keepGoing === false || this.tickCount >= this.maxTicks || this.isPaused?.()) {
      this.stop();
      return false;
    }
    return true;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.timer = setInterval(() => {
      void this.triggerOnce();
    }, this.intervalMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"")) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseAutonomousSlashCommand(
  rawInput: string,
): ParsedAutonomousCommand | null {
  const trimmed = rawInput.trim();
  if (trimmed === "/goal" || trimmed === "/goal status") {
    return { kind: "goal_status" };
  }
  if (trimmed === "/goal clear" || trimmed === "/goal reset") {
    return { kind: "goal_clear" };
  }
  if (trimmed.startsWith("/goal ")) {
    const goal = unquote(trimmed.slice("/goal ".length));
    return goal ? { kind: "goal_set", goal } : { kind: "goal_status" };
  }

  if (trimmed === "/heartbeat" || trimmed === "/heartbeat status") {
    return { kind: "heartbeat_status" };
  }
  if (trimmed === "/heartbeat stop") {
    return { kind: "heartbeat_stop" };
  }
  if (trimmed.startsWith("/heartbeat start") || trimmed.startsWith("/heartbeat ")) {
    const intervalMatch = trimmed.match(/--interval\s+(\d+)/);
    const maxMatch = trimmed.match(/--max-ticks\s+(\d+)/);
    return {
      kind: "heartbeat_start",
      ...(intervalMatch ? { intervalMs: Number.parseInt(intervalMatch[1]!, 10) } : {}),
      ...(maxMatch ? { maxTicks: Number.parseInt(maxMatch[1]!, 10) } : {}),
    };
  }

  if (trimmed === "/autonomous" || trimmed.startsWith("/autonomous ")) {
    const gateMatch =
      trimmed.match(/--gate\s+"([^"]+)"/) ??
      trimmed.match(/--gate\s+'([^']+)'/) ??
      trimmed.match(/--gate\s+(\S+)/);
    if (!gateMatch || !gateMatch[1]) {
      return null;
    }
    const maxMatch = trimmed.match(/--max-iterations\s+(\d+)/);
    return {
      kind: "autonomous_run",
      gateCommand: gateMatch[1],
      maxIterations: maxMatch
        ? Math.max(1, Number.parseInt(maxMatch[1]!, 10))
        : DEFAULT_MAX_AUTONOMOUS_ITERATIONS,
    };
  }

  return null;
}
