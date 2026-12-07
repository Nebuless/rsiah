import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  pinTier3Digests,
  type Tier3Pin,
  verifyTier3Digests,
} from "@harsi/core";
import { type SimRecord, SimStore } from "./sim-store.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_CANARY_WINDOW_TURNS = 20 as const;
export const DEFAULT_CANARY_MIN_TURNS = 15 as const;
export const DEFAULT_CANARY_MIN_SESSIONS = 2 as const;
export const DEFAULT_CANARY_ERROR_SPIKE_THRESHOLD = 0.15 as const;
export const DEFAULT_CANARY_TARGETED_CORRECTION_THRESHOLD = 3 as const;

export interface CanaryPromotion {
  readonly commitSha: string;
  readonly rootCauseId: string;
  readonly tier: 1 | 2;
  readonly targetNamespaces?: readonly string[];
  readonly baselineErrorRate: number;
  readonly promotedAt: number;
  readonly summary?: string;
  readonly operationKind?: "prune";
  readonly promptTokensBefore?: number;
  readonly promptTokensAfter?: number;
  readonly tokensPerTaskBefore?: number;
  readonly tokensPerTaskAfter?: number;
}

export interface CanaryTurnObservation {
  readonly sessionId: string;
  readonly namespace?: string;
  readonly replErrorCount: number;
  readonly replCallCount: number;
  readonly targetedCorrection?: boolean;
  readonly correctionNamespace?: string;
  readonly timestamp?: number;
}

export interface CanaryEvent {
  readonly kind: "canary_warning" | "canary_reverted" | "rsi_paused" | "manual_undo";
  readonly commitSha?: string;
  readonly rootCauseId?: string;
  readonly message: string;
  readonly timestamp: number;
}

export interface CanaryEvaluationResult {
  readonly status: "ok" | "paused" | "canary_warning" | "reverted";
  readonly commitSha?: string;
  readonly sessionsObserved: number;
  readonly windowTurnsObserved: number;
  readonly errorRate: number;
  readonly baselineErrorRate: number;
  readonly errorRateDelta: number;
  readonly targetedCorrections: number;
  readonly revertedCommitSha?: string;
  readonly simRecordId?: string;
  readonly warnings: readonly string[];
}

export interface CanaryMonitorOptions {
  readonly piHome: string;
  readonly simStore?: SimStore;
  readonly windowTurns?: number;
  readonly minTurns?: number;
  readonly minSessions?: number;
  readonly errorSpikeThreshold?: number;
  readonly targetedCorrectionThreshold?: number;
  readonly tier3Pin?: Tier3Pin;
  readonly extraGatePaths?: readonly string[];
  readonly onEvent?: (event: CanaryEvent) => void;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

/**
 * Scoped cross-session CanaryMonitor tracking promoted RSI commits over a sliding
 * `windowTurns` window (`minTurns: 15`, `minSessions: 2`, `errorSpike >= +0.15` or
 * `>= 3` targeted corrections).
 *
 * - Single-session spikes emit `"canary_warning"` without reverting Git or poisoning SIM.
 * - Multi-session breaches execute `git revert --no-edit <commitSha>`, re-verify Tier-3
 *   digests, and append a `"reverted"` `SimRecord` to `<piHome>/harness/sim/sim-log.jsonl`.
 */
export class CanaryMonitor {
  readonly piHome: string;
  readonly harnessDir: string;
  readonly simStore: SimStore;
  readonly windowTurns: number;
  readonly minTurns: number;
  readonly minSessions: number;
  readonly errorSpikeThreshold: number;
  readonly targetedCorrectionThreshold: number;
  readonly extraGatePaths?: readonly string[];

  private tier3Pin?: Tier3Pin;
  private readonly onEvent?: (event: CanaryEvent) => void;
  private rsiPaused = false;
  private activePromotion: CanaryPromotion | null = null;
  private window: CanaryTurnObservation[] = [];

  constructor(options: CanaryMonitorOptions) {
    this.piHome = path.resolve(options.piHome);
    this.harnessDir = path.join(this.piHome, "harness");
    this.simStore = options.simStore ?? new SimStore(this.piHome);
    this.windowTurns = options.windowTurns ?? DEFAULT_CANARY_WINDOW_TURNS;
    this.minTurns = options.minTurns ?? DEFAULT_CANARY_MIN_TURNS;
    this.minSessions = options.minSessions ?? DEFAULT_CANARY_MIN_SESSIONS;
    this.errorSpikeThreshold =
      options.errorSpikeThreshold ?? DEFAULT_CANARY_ERROR_SPIKE_THRESHOLD;
    this.targetedCorrectionThreshold =
      options.targetedCorrectionThreshold ?? DEFAULT_CANARY_TARGETED_CORRECTION_THRESHOLD;
    if (options.extraGatePaths !== undefined) {
      this.extraGatePaths = options.extraGatePaths;
    }
    if (options.tier3Pin !== undefined) {
      this.tier3Pin = options.tier3Pin;
    }
    if (options.onEvent !== undefined) {
      this.onEvent = options.onEvent;
    }
  }

  isRsiPaused(): boolean {
    return this.rsiPaused;
  }

  setRsiPaused(paused: boolean): void {
    this.rsiPaused = paused;
    this.onEvent?.({
      kind: "rsi_paused",
      message: paused ? "RSI paused by host/operator" : "RSI resumed by host/operator",
      timestamp: Date.now(),
    });
  }

  setTier3Pin(pin: Tier3Pin): void {
    this.tier3Pin = pin;
  }

  getActivePromotion(): CanaryPromotion | null {
    return this.activePromotion;
  }

  getWindowSnapshot(): readonly CanaryTurnObservation[] {
    return [...this.window];
  }

  trackPromotion(promotion: CanaryPromotion): void {
    this.activePromotion = promotion;
    this.window = [];
  }

  private async ensureAndVerifyTier3Digests(): Promise<void> {
    if (!this.tier3Pin) {
      this.tier3Pin = await pinTier3Digests(this.harnessDir, this.extraGatePaths);
    }
    await verifyTier3Digests(this.tier3Pin, this.harnessDir);
  }

  private matchesScope(
    turn: CanaryTurnObservation,
    targetNamespaces: readonly string[] | undefined,
  ): boolean {
    if (!targetNamespaces || targetNamespaces.length === 0) {
      return true;
    }
    if (!turn.namespace) {
      return true;
    }
    return targetNamespaces.includes(turn.namespace);
  }

  private matchesCorrectionScope(
    turn: CanaryTurnObservation,
    targetNamespaces: readonly string[] | undefined,
  ): boolean {
    if (!turn.targetedCorrection) {
      return false;
    }
    if (!targetNamespaces || targetNamespaces.length === 0) {
      return true;
    }
    const ns = turn.correctionNamespace ?? turn.namespace;
    if (!ns) {
      return true;
    }
    return targetNamespaces.includes(ns);
  }

  async recordTurn(obs: CanaryTurnObservation): Promise<CanaryEvaluationResult> {
    if (this.rsiPaused) {
      return {
        status: "paused",
        ...(this.activePromotion ? { commitSha: this.activePromotion.commitSha } : {}),
        sessionsObserved: 0,
        windowTurnsObserved: this.window.length,
        errorRate: 0,
        baselineErrorRate: this.activePromotion?.baselineErrorRate ?? 0,
        errorRateDelta: 0,
        targetedCorrections: 0,
        warnings: ["RSI is paused"],
      };
    }

    if (!this.activePromotion) {
      return {
        status: "ok",
        sessionsObserved: 0,
        windowTurnsObserved: 0,
        errorRate: 0,
        baselineErrorRate: 0,
        errorRateDelta: 0,
        targetedCorrections: 0,
        warnings: [],
      };
    }

    this.window.push(obs);
    if (this.window.length > this.windowTurns) {
      this.window = this.window.slice(this.window.length - this.windowTurns);
    }

    const promo = this.activePromotion;
    const scopedTurns = this.window.filter((turn) =>
      this.matchesScope(turn, promo.targetNamespaces),
    );
    const sessions = new Set(scopedTurns.map((t) => t.sessionId));

    let totalCalls = 0;
    let totalErrors = 0;
    let targetedCorrections = 0;
    for (const turn of scopedTurns) {
      totalCalls += Math.max(0, turn.replCallCount);
      totalErrors += Math.max(0, turn.replErrorCount);
    }
    for (const turn of this.window) {
      if (this.matchesCorrectionScope(turn, promo.targetNamespaces)) {
        targetedCorrections += 1;
        sessions.add(turn.sessionId);
      }
    }

    const errorRate = totalCalls > 0 ? totalErrors / totalCalls : 0;
    const errorRateDelta = errorRate - promo.baselineErrorRate;
    const windowTurnsObserved = scopedTurns.length;
    const sessionsObserved = sessions.size;

    const errorSpikeTriggered =
      windowTurnsObserved >= this.minTurns &&
      errorRateDelta >= this.errorSpikeThreshold;
    const correctionTriggered =
      targetedCorrections >= this.targetedCorrectionThreshold;

    if (!errorSpikeTriggered && !correctionTriggered) {
      return {
        status: "ok",
        commitSha: promo.commitSha,
        sessionsObserved,
        windowTurnsObserved,
        errorRate,
        baselineErrorRate: promo.baselineErrorRate,
        errorRateDelta,
        targetedCorrections,
        warnings: [],
      };
    }

    // Single-session spike: emit canary_warning WITHOUT reverting Git or poisoning SIM.
    if (sessionsObserved < this.minSessions) {
      const warningMsg = `canary_warning: commit ${promo.commitSha.slice(0, 8)} showed single-session regression (sessions=${sessionsObserved}, turns=${windowTurnsObserved}, errorDelta=${errorRateDelta.toFixed(3)}, corrections=${targetedCorrections})`;
      this.onEvent?.({
        kind: "canary_warning",
        commitSha: promo.commitSha,
        rootCauseId: promo.rootCauseId,
        message: warningMsg,
        timestamp: Date.now(),
      });
      return {
        status: "canary_warning",
        commitSha: promo.commitSha,
        sessionsObserved,
        windowTurnsObserved,
        errorRate,
        baselineErrorRate: promo.baselineErrorRate,
        errorRateDelta,
        targetedCorrections,
        warnings: [warningMsg],
      };
    }

    // Multi-session breach: automatic git revert + Tier-3 digest re-verification + SIM log.
    await runGit(this.harnessDir, ["revert", "--no-edit", promo.commitSha]);
    await this.ensureAndVerifyTier3Digests();

    const simRecord: SimRecord = await this.simStore.append({
      rootCauseId: promo.rootCauseId,
      summary: `Canary reverted ${promo.commitSha.slice(0, 8)}: multi-session regression`,
      outcome: "reverted",
      tier: promo.tier,
      mode: "parallel",
      rationale: `Canary breach across ${sessionsObserved} sessions (turns=${windowTurnsObserved}, errorDelta=${errorRateDelta.toFixed(3)}, corrections=${targetedCorrections})`,
      predictedOutcome: "Stable error rate and zero correction spike across sessions",
      observedOutcome: `Error rate ${(errorRate * 100).toFixed(1)}% (delta +${(errorRateDelta * 100).toFixed(1)}%), corrections=${targetedCorrections}`,
      scoreDelta: -Math.max(0.01, errorRateDelta),
      changedFiles: [],
      revertedCommitSha: promo.commitSha,
      ...(promo.operationKind ? { operationKind: promo.operationKind } : {}),
      ...(promo.promptTokensBefore !== undefined ? { promptTokensBefore: promo.promptTokensBefore } : {}),
      ...(promo.promptTokensAfter !== undefined ? { promptTokensAfter: promo.promptTokensAfter } : {}),
      ...(promo.tokensPerTaskBefore !== undefined ? { tokensPerTaskBefore: promo.tokensPerTaskBefore } : {}),
      ...(promo.tokensPerTaskAfter !== undefined ? { tokensPerTaskAfter: promo.tokensPerTaskAfter } : {}),
      reason: errorSpikeTriggered ? "CANARY_ERROR_SPIKE" : "CANARY_TARGETED_CORRECTIONS",
      baselineMetrics: { errorRate: promo.baselineErrorRate },
      candidateMetrics: { errorRate, targetedCorrections },
      provenance: {
        authorRole: "optimizer",
        timestamp: Date.now(),
      },
    });

    const revertedCommitSha = promo.commitSha;
    this.activePromotion = null;
    this.window = [];

    this.onEvent?.({
      kind: "canary_reverted",
      commitSha: revertedCommitSha,
      rootCauseId: promo.rootCauseId,
      message: `Canary auto-reverted commit ${revertedCommitSha.slice(0, 8)} across ${sessionsObserved} sessions`,
      timestamp: Date.now(),
    });

    return {
      status: "reverted",
      commitSha: revertedCommitSha,
      sessionsObserved,
      windowTurnsObserved,
      errorRate,
      baselineErrorRate: promo.baselineErrorRate,
      errorRateDelta,
      targetedCorrections,
      revertedCommitSha,
      simRecordId: simRecord.id,
      warnings: [],
    };
  }

  async getHarnessDiff(): Promise<string> {
    const status = await runGit(this.harnessDir, ["status", "--short"]);
    const countRaw = await runGit(this.harnessDir, ["rev-list", "--count", "HEAD"]);
    const count = Number.parseInt(countRaw, 10);
    const committedDiff =
      Number.isFinite(count) && count > 1
        ? await runGit(this.harnessDir, ["diff", "HEAD~1..HEAD"])
        : "";
    const unstagedDiff = await runGit(this.harnessDir, ["diff"]);
    return [committedDiff, unstagedDiff, status].filter((s) => s.length > 0).join("\n");
  }

  async undoLastHarnessEdit(logToSim: boolean): Promise<{
    readonly revertedCommitSha: string | null;
    readonly simRecordId?: string;
  }> {
    const countRaw = await runGit(this.harnessDir, ["rev-list", "--count", "HEAD"]);
    const count = Number.parseInt(countRaw, 10);
    if (!Number.isFinite(count) || count <= 1) {
      return { revertedCommitSha: null };
    }

    const headSha = await runGit(this.harnessDir, ["rev-parse", "HEAD"]);
    await runGit(this.harnessDir, ["revert", "--no-edit", headSha]);
    await this.ensureAndVerifyTier3Digests();

    const promo = this.activePromotion;
    if (promo && promo.commitSha === headSha) {
      this.activePromotion = null;
      this.window = [];
    }

    let simRecordId: string | undefined;
    if (logToSim) {
      const rec = await this.simStore.append({
        rootCauseId: promo?.rootCauseId ?? "manual-undo",
        summary: `Operator undo of harness commit ${headSha.slice(0, 8)}`,
        outcome: "reverted",
        tier: promo?.tier ?? 1,
        mode: "sequential",
        rationale: "Manual /harness undo requested by operator",
        predictedOutcome: "Restore previous harness state",
        observedOutcome: `Reverted commit ${headSha.slice(0, 8)}`,
        scoreDelta: 0,
        changedFiles: [],
        revertedCommitSha: headSha,
        reason: "MANUAL_UNDO",
        ...(promo?.commitSha === headSha ? {
          ...(promo.operationKind !== undefined ? { operationKind: promo.operationKind } : {}),
          ...(promo.promptTokensBefore !== undefined ? { promptTokensBefore: promo.promptTokensBefore } : {}),
          ...(promo.promptTokensAfter !== undefined ? { promptTokensAfter: promo.promptTokensAfter } : {}),
          ...(promo.tokensPerTaskBefore !== undefined ? { tokensPerTaskBefore: promo.tokensPerTaskBefore } : {}),
          ...(promo.tokensPerTaskAfter !== undefined ? { tokensPerTaskAfter: promo.tokensPerTaskAfter } : {}),
        } : {}),
        provenance: {
          authorRole: "optimizer",
          timestamp: Date.now(),
        },
      });
      simRecordId = rec.id;
    }

    this.onEvent?.({
      kind: "manual_undo",
      commitSha: headSha,
      ...(promo?.rootCauseId ? { rootCauseId: promo.rootCauseId } : {}),
      message: `Reverted harness commit ${headSha.slice(0, 8)}`,
      timestamp: Date.now(),
    });

    return {
      revertedCommitSha: headSha,
      ...(simRecordId !== undefined ? { simRecordId } : {}),
    };
  }
}
