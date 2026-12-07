import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DivergentWorkflowReplayError,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowStepRecord,
  type WorkflowStepStatus,
} from "./types.js";

/**
 * Deterministic canonical JSON serialization with sorted object keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : canonicalJsonStringify(item),
    );
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`,
    );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function computeInputDigest(input: unknown): string {
  const canonical = canonicalJsonStringify(input);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

interface RawRunRow {
  run_id: string;
  workflow_name: string;
  parent_conv_id: string | null;
  status: string;
  input_json: string | null;
  result_json: string | null;
  error_json: string | null;
  cost_usd: number;
  tokens_used: number;
  task_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RawStepRow {
  run_id: string;
  step_key: string;
  kind: string;
  status: string;
  input_digest: string;
  output_json: string | null;
  child_conv_id: string | null;
  cost_usd: number;
  tokens_used: number;
  created_at: number;
  updated_at: number;
}

function mapRunRow(row: RawRunRow): WorkflowRunRecord {
  return {
    runId: row.run_id,
    workflowName: row.workflow_name,
    parentConvId: row.parent_conv_id,
    status: row.status as WorkflowRunStatus,
    inputJson: row.input_json,
    resultJson: row.result_json,
    errorJson: row.error_json,
    costUsd: Number(row.cost_usd ?? 0),
    tokensUsed: Number(row.tokens_used ?? 0),
    taskId: row.task_id,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapStepRow(row: RawStepRow): WorkflowStepRecord {
  return {
    runId: row.run_id,
    stepKey: row.step_key,
    kind: row.kind,
    status: row.status as WorkflowStepStatus,
    inputDigest: row.input_digest,
    outputJson: row.output_json,
    childConvId: row.child_conv_id,
    costUsd: Number(row.cost_usd ?? 0),
    tokensUsed: Number(row.tokens_used ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface StepExecutionOutcome<T> {
  readonly value: T;
  readonly childConvId?: string;
  readonly costUsd?: number;
  readonly tokensUsed?: number;
}

/**
 * SQLite WAL journal (`wf_runs` + `wf_steps`) supporting deterministic replay,
 * divergent-input detection, and cumulative usage accounting.
 */
export class WorkflowJournal {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS wf_runs (
        run_id TEXT PRIMARY KEY,
        workflow_name TEXT NOT NULL,
        parent_conv_id TEXT,
        status TEXT NOT NULL,
        input_json TEXT,
        result_json TEXT,
        error_json TEXT,
        cost_usd REAL DEFAULT 0,
        tokens_used INTEGER DEFAULT 0,
        task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wf_steps (
        run_id TEXT NOT NULL REFERENCES wf_runs(run_id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        output_json TEXT,
        child_conv_id TEXT,
        cost_usd REAL DEFAULT 0,
        tokens_used INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, step_key)
      );
    `);
  }

  createOrResumeRun(params: {
    readonly runId: string;
    readonly workflowName: string;
    readonly parentConvId?: string | null;
    readonly input?: unknown;
    readonly taskId?: string | null;
  }): WorkflowRunRecord {
    const existing = this.getRun(params.runId);
    if (existing) {
      if (params.taskId && !existing.taskId) {
        this.db
          .prepare("UPDATE wf_runs SET task_id = ?, updated_at = ? WHERE run_id = ?")
          .run(params.taskId, Date.now(), params.runId);
        return this.getRun(params.runId)!;
      }
      return existing;
    }

    const now = Date.now();
    const inputJson =
      params.input === undefined ? null : canonicalJsonStringify(params.input);
    this.db
      .prepare(
        `INSERT INTO wf_runs (
          run_id, workflow_name, parent_conv_id, status, input_json,
          result_json, error_json, cost_usd, tokens_used, task_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?, ?)`,
      )
      .run(
        params.runId,
        params.workflowName,
        params.parentConvId ?? null,
        "running",
        inputJson,
        params.taskId ?? null,
        now,
        now,
      );

    return this.getRun(params.runId)!;
  }

  getRun(runId: string): WorkflowRunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM wf_runs WHERE run_id = ?")
      .get(runId) as RawRunRow | undefined;
    return row ? mapRunRow(row) : undefined;
  }

  listRuns(): WorkflowRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM wf_runs ORDER BY created_at DESC")
      .all() as unknown as RawRunRow[];
    return rows.map(mapRunRow);
  }

  updateRun(
    runId: string,
    patch: {
      readonly status?: WorkflowRunStatus;
      readonly result?: unknown;
      readonly error?: unknown;
      readonly taskId?: string;
    },
  ): void {
    const existing = this.getRun(runId);
    if (!existing) {
      return;
    }
    const now = Date.now();
    const status = patch.status ?? existing.status;
    const resultJson =
      patch.result !== undefined
        ? JSON.stringify(patch.result)
        : existing.resultJson;
    const errorJson =
      patch.error !== undefined ? JSON.stringify(patch.error) : existing.errorJson;
    const taskId = patch.taskId ?? existing.taskId;

    this.db
      .prepare(
        `UPDATE wf_runs
         SET status = ?, result_json = ?, error_json = ?, task_id = ?, updated_at = ?
         WHERE run_id = ?`,
      )
      .run(status, resultJson, errorJson, taskId, now, runId);
  }

  getStep(runId: string, stepKey: string): WorkflowStepRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM wf_steps WHERE run_id = ? AND step_key = ?")
      .get(runId, stepKey) as RawStepRow | undefined;
    return row ? mapStepRow(row) : undefined;
  }

  listSteps(runId: string): WorkflowStepRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM wf_steps WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as unknown as RawStepRow[];
    return rows.map(mapStepRow);
  }

  upsertStepState(params: {
    readonly runId: string;
    readonly stepKey: string;
    readonly kind: string;
    readonly status: WorkflowStepStatus;
    readonly inputDigest: string;
    readonly output?: unknown;
    readonly childConvId?: string | null;
    readonly costUsd?: number;
    readonly tokensUsed?: number;
  }): void {
    const now = Date.now();
    const existing = this.getStep(params.runId, params.stepKey);
    const outputJson =
      params.output !== undefined
        ? JSON.stringify(params.output)
        : (existing?.outputJson ?? null);
    const childConvId =
      params.childConvId !== undefined
        ? params.childConvId
        : (existing?.childConvId ?? null);
    const costUsd = params.costUsd ?? existing?.costUsd ?? 0;
    const tokensUsed = params.tokensUsed ?? existing?.tokensUsed ?? 0;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO wf_steps (
            run_id, step_key, kind, status, input_digest, output_json,
            child_conv_id, cost_usd, tokens_used, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.runId,
          params.stepKey,
          params.kind,
          params.status,
          params.inputDigest,
          outputJson,
          childConvId,
          costUsd,
          tokensUsed,
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `UPDATE wf_steps
           SET status = ?, output_json = ?, child_conv_id = ?, cost_usd = ?, tokens_used = ?, updated_at = ?
           WHERE run_id = ? AND step_key = ?`,
        )
        .run(
          params.status,
          outputJson,
          childConvId,
          costUsd,
          tokensUsed,
          now,
          params.runId,
          params.stepKey,
        );
    }
    this.recomputeRunTotals(params.runId);
  }

  recomputeRunTotals(runId: string): { readonly costUsd: number; readonly tokensUsed: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total_cost,
                COALESCE(SUM(tokens_used), 0) AS total_tokens
         FROM wf_steps WHERE run_id = ?`,
      )
      .get(runId) as { total_cost: number; total_tokens: number } | undefined;
    const costUsd = Number(row?.total_cost ?? 0);
    const tokensUsed = Number(row?.total_tokens ?? 0);
    this.db
      .prepare(
        "UPDATE wf_runs SET cost_usd = ?, tokens_used = ?, updated_at = ? WHERE run_id = ?",
      )
      .run(costUsd, tokensUsed, Date.now(), runId);
    return { costUsd, tokensUsed };
  }

  /**
   * Execute a journaled step with canonical input digest verification and
   * zero-duplicate replay on resume.
   */
  async runStep<T>(params: {
    readonly runId: string;
    readonly stepKey: string;
    readonly kind: string;
    readonly input: unknown;
    readonly execute: () => Promise<StepExecutionOutcome<T>>;
  }): Promise<{
    readonly value: T;
    readonly replayed: boolean;
    readonly costUsd: number;
    readonly tokensUsed: number;
  }> {
    const actualDigest = computeInputDigest(params.input);
    const existing = this.getStep(params.runId, params.stepKey);

    if (existing) {
      if (existing.inputDigest !== actualDigest) {
        throw new DivergentWorkflowReplayError(
          params.runId,
          params.stepKey,
          existing.inputDigest,
          actualDigest,
        );
      }
      if (existing.status === "completed") {
        const parsed =
          existing.outputJson !== null
            ? (JSON.parse(existing.outputJson) as T)
            : (undefined as T);
        return {
          value: parsed,
          replayed: true,
          costUsd: existing.costUsd,
          tokensUsed: existing.tokensUsed,
        };
      }
    } else {
      this.upsertStepState({
        runId: params.runId,
        stepKey: params.stepKey,
        kind: params.kind,
        status: "running",
        inputDigest: actualDigest,
      });
    }

    try {
      const outcome = await params.execute();
      this.upsertStepState({
        runId: params.runId,
        stepKey: params.stepKey,
        kind: params.kind,
        status: "completed",
        inputDigest: actualDigest,
        output: outcome.value ?? null,
        childConvId: outcome.childConvId ?? null,
        costUsd: outcome.costUsd ?? 0,
        tokensUsed: outcome.tokensUsed ?? 0,
      });
      return {
        value: outcome.value,
        replayed: false,
        costUsd: outcome.costUsd ?? 0,
        tokensUsed: outcome.tokensUsed ?? 0,
      };
    } catch (err) {
      // Only mark failed if not suspending for a checkpoint
      if (
        !(err instanceof Error && err.name === "PauseForCheckpointControl")
      ) {
        this.upsertStepState({
          runId: params.runId,
          stepKey: params.stepKey,
          kind: params.kind,
          status: "failed",
          inputDigest: actualDigest,
          output: { error: err instanceof Error ? err.message : String(err) },
        });
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
