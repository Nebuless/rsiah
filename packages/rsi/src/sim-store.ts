import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { SimRecordSummary } from "@harsi/core";
import { scanContent } from "@harsi/guardrails";

export type SimRecordOutcome = "promoted" | "rejected" | "reverted";

export interface SimProvenance {
  readonly sourceConvId?: string;
  readonly runId?: string;
  readonly authorRole: string;
  readonly timestamp: number;
}

export interface SimEfficiencyMetrics {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly tokensPerTask?: number;
  readonly cacheHitRate?: number;
  readonly opsPerCell?: number;
  readonly usdPerTask?: number;
}

export interface SimRecord {
  readonly id: string;
  readonly rootCauseId: string;
  readonly summary: string;
  readonly outcome: SimRecordOutcome;
  readonly tier: 1 | 2 | 3;
  readonly mode: "parallel" | "sequential";
  readonly rationale: string;
  readonly predictedOutcome: string;
  readonly observedOutcome: string;
  readonly scoreDelta: number;
  readonly changedFiles: readonly string[];
  readonly commitSha?: string;
  readonly revertedCommitSha?: string;
  readonly reason?: string;
  readonly operationKind?: "prune";
  readonly promptTokensBefore?: number;
  readonly promptTokensAfter?: number;
  readonly tokensPerTaskBefore?: number;
  readonly tokensPerTaskAfter?: number;
  readonly metrics?: SimEfficiencyMetrics;
  readonly baselineMetrics?: Readonly<Record<string, number>>;
  readonly candidateMetrics?: Readonly<Record<string, number>>;
  readonly provenance: SimProvenance;
  readonly createdAt: number;
}

export interface CreateSimRecordInput {
  readonly id?: string;
  readonly rootCauseId: string;
  readonly summary: string;
  readonly outcome: SimRecordOutcome;
  readonly tier: 1 | 2 | 3;
  readonly mode: "parallel" | "sequential";
  readonly rationale: string;
  readonly predictedOutcome: string;
  readonly observedOutcome: string;
  readonly scoreDelta: number;
  readonly changedFiles: readonly string[];
  readonly commitSha?: string;
  readonly revertedCommitSha?: string;
  readonly reason?: string;
  readonly operationKind?: "prune";
  readonly promptTokensBefore?: number;
  readonly promptTokensAfter?: number;
  readonly tokensPerTaskBefore?: number;
  readonly tokensPerTaskAfter?: number;
  readonly metrics?: SimEfficiencyMetrics;
  readonly baselineMetrics?: Readonly<Record<string, number>>;
  readonly candidateMetrics?: Readonly<Record<string, number>>;
  readonly provenance: SimProvenance;
  readonly createdAt?: number;
}

export interface RootCauseSummary {
  readonly rootCauseId: string;
  readonly total: number;
  readonly promoted: number;
  readonly rejected: number;
  readonly reverted: number;
  readonly latestCommitSha?: string;
  readonly lastOutcome?: SimRecordOutcome;
  readonly records: readonly SimRecord[];
}

export interface SimListFilter {
  readonly rootCauseId?: string;
  readonly outcome?: SimRecordOutcome;
}

export class SimAccessDeniedError extends Error {
  readonly code = "SIM_ACCESS_DENIED" as const;

  constructor(role: string | undefined) {
    super(
      `Access to <piHome>/harness/sim/ denied for role '${role ?? "none"}' (optimizer role required)`,
    );
    this.name = "SimAccessDeniedError";
  }
}

export class SimSafetyError extends Error {
  readonly code = "SIM_UNSAFE_CONTENT" as const;

  constructor(message: string) {
    super(message);
    this.name = "SimSafetyError";
  }
}

function assertTextSafeForSim(label: string, text: string | undefined): void {
  if (!text) {
    return;
  }
  const scan = scanContent(text);
  if (!scan.clean) {
    const categories = [...new Set(scan.findings.map((f) => f.category))].join(", ");
    throw new SimSafetyError(`Blocked SIM record ${label}: unsafe content (${categories})`);
  }
}

/**
 * Append-only Self-Improvement Memory (SIM) store at `<piHome>/harness/sim/sim-log.jsonl`.
 * Groups promoted, rejected, and reverted harness edits by `rootCauseId` with full provenance
 * and enforces strict role isolation (`role === "optimizer"`).
 */
export class SimStore {
  readonly piHome: string;
  readonly simDir: string;
  readonly logPath: string;

  constructor(piHome: string) {
    this.piHome = path.resolve(piHome);
    this.simDir = path.join(this.piHome, "harness", "sim");
    this.logPath = path.join(this.simDir, "sim-log.jsonl");
  }

  static isOptimizerRole(role?: string): boolean {
    return role === "optimizer";
  }

  assertOptimizerRole(role?: string): void {
    if (!SimStore.isOptimizerRole(role)) {
      throw new SimAccessDeniedError(role);
    }
  }

  async append(input: CreateSimRecordInput): Promise<SimRecord> {
    assertTextSafeForSim("summary", input.summary);
    assertTextSafeForSim("rationale", input.rationale);
    assertTextSafeForSim("predictedOutcome", input.predictedOutcome);
    assertTextSafeForSim("observedOutcome", input.observedOutcome);
    assertTextSafeForSim("reason", input.reason);

    const createdAt = input.createdAt ?? Date.now();
    const record: SimRecord = {
      id: input.id ?? `sim_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      rootCauseId: input.rootCauseId,
      summary: input.summary,
      outcome: input.outcome,
      tier: input.tier,
      mode: input.mode,
      rationale: input.rationale,
      predictedOutcome: input.predictedOutcome,
      observedOutcome: input.observedOutcome,
      scoreDelta: input.scoreDelta,
      changedFiles: [...input.changedFiles],
      ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      ...(input.revertedCommitSha !== undefined
        ? { revertedCommitSha: input.revertedCommitSha }
        : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.operationKind !== undefined ? { operationKind: input.operationKind } : {}),
      ...(input.promptTokensBefore !== undefined ? { promptTokensBefore: input.promptTokensBefore } : {}),
      ...(input.promptTokensAfter !== undefined ? { promptTokensAfter: input.promptTokensAfter } : {}),
      ...(input.tokensPerTaskBefore !== undefined ? { tokensPerTaskBefore: input.tokensPerTaskBefore } : {}),
      ...(input.tokensPerTaskAfter !== undefined ? { tokensPerTaskAfter: input.tokensPerTaskAfter } : {}),
      ...(input.metrics !== undefined ? { metrics: input.metrics } : {}),
      ...(input.baselineMetrics !== undefined
        ? { baselineMetrics: input.baselineMetrics }
        : {}),
      ...(input.candidateMetrics !== undefined
        ? { candidateMetrics: input.candidateMetrics }
        : {}),
      provenance: {
        ...(input.provenance.sourceConvId !== undefined
          ? { sourceConvId: input.provenance.sourceConvId }
          : {}),
        ...(input.provenance.runId !== undefined
          ? { runId: input.provenance.runId }
          : {}),
        authorRole: input.provenance.authorRole,
        timestamp: input.provenance.timestamp,
      },
      createdAt,
    };

    await mkdir(this.simDir, { recursive: true });
    await appendFile(this.logPath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  async listRecords(
    filterOrRootCauseId?: string | SimListFilter,
  ): Promise<readonly SimRecord[]> {
    let raw = "";
    try {
      raw = await readFile(this.logPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const filter: SimListFilter =
      typeof filterOrRootCauseId === "string"
        ? { rootCauseId: filterOrRootCauseId }
        : (filterOrRootCauseId ?? {});

    const records: SimRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const parsed = JSON.parse(trimmed) as SimRecord;
      if (filter.rootCauseId !== undefined && parsed.rootCauseId !== filter.rootCauseId) {
        continue;
      }
      if (filter.outcome !== undefined && parsed.outcome !== filter.outcome) {
        continue;
      }
      records.push(parsed);
    }
    return records;
  }

  async listByRootCause(rootCauseId: string): Promise<readonly SimRecord[]> {
    return this.listRecords({ rootCauseId });
  }

  async groupByRootCause(): Promise<Readonly<Record<string, readonly SimRecord[]>>> {
    const all = await this.listRecords();
    const grouped: Record<string, SimRecord[]> = {};
    for (const record of all) {
      const list = grouped[record.rootCauseId];
      if (list) {
        list.push(record);
      } else {
        grouped[record.rootCauseId] = [record];
      }
    }
    return grouped;
  }

  async summarizeRootCause(rootCauseId: string): Promise<RootCauseSummary> {
    const records = await this.listByRootCause(rootCauseId);
    let promoted = 0;
    let rejected = 0;
    let reverted = 0;
    let latestCommitSha: string | undefined;
    let lastOutcome: SimRecordOutcome | undefined;

    for (const rec of records) {
      if (rec.outcome === "promoted") {
        promoted += 1;
      } else if (rec.outcome === "rejected") {
        rejected += 1;
      } else if (rec.outcome === "reverted") {
        reverted += 1;
      }
      if (rec.commitSha) {
        latestCommitSha = rec.commitSha;
      }
      lastOutcome = rec.outcome;
    }

    return {
      rootCauseId,
      total: records.length,
      promoted,
      rejected,
      reverted,
      ...(latestCommitSha !== undefined ? { latestCommitSha } : {}),
      ...(lastOutcome !== undefined ? { lastOutcome } : {}),
      records,
    };
  }

  async readForRole(
    role: string | undefined,
    filterOrRootCauseId?: string | SimListFilter,
  ): Promise<readonly SimRecord[]> {
    this.assertOptimizerRole(role);
    return this.listRecords(filterOrRootCauseId);
  }

  async writeForRole(
    role: string | undefined,
    input: CreateSimRecordInput,
  ): Promise<SimRecord> {
    this.assertOptimizerRole(role);
    return this.append(input);
  }

  toSummary(record: SimRecord): SimRecordSummary {
    return {
      id: record.id,
      rootCauseId: record.rootCauseId,
      summary: record.summary,
      createdAt: record.createdAt,
      outcome: record.outcome,
      ...(record.revertedCommitSha !== undefined
        ? { revertedCommitSha: record.revertedCommitSha }
        : {}),
    };
  }
}
