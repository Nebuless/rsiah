import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  assertContentSafe,
  assertObservationInputsSafe,
  buildProvenance,
  resolveDefaultProject,
  sha256Utf8,
  verifyUtf8BytesEqual,
} from "./safety.js";
import type {
  CogneeOutboxEntry,
  CurrentProjectInfo,
  MemoryObservation,
  MemoryProvenance,
  MemorySaveInput,
  MemorySearchInput,
  MemorySessionSummaryInput,
  MemorySessionSummaryRecord,
  MemoryTimelineInput,
} from "./types.js";

export interface Fts5MemoryStoreOptions {
  readonly dbPath: string;
  readonly project?: string;
  readonly workspaceDir?: string;
  readonly defaultProvenance?: Partial<MemoryProvenance>;
}

type SqlRow = Record<string, SQLOutputValue>;

function readRowString(row: SqlRow, key: string): string {
  const val = row[key];
  return typeof val === "string" ? val : "";
}

function readRowNullableString(row: SqlRow, key: string): string | undefined {
  const val = row[key];
  return typeof val === "string" ? val : undefined;
}

function readRowNumber(row: SqlRow, key: string): number {
  const val = row[key];
  return typeof val === "number" ? val : Number(val ?? 0);
}

function parseJsonStringArray(raw: string): readonly string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // ignore malformed tags
  }
  return [];
}

function parseProvenanceJson(
  raw: string,
  fallbackProject: string,
  fallbackCreatedAt: string,
): MemoryProvenance {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const role = typeof rec["role"] === "string" ? rec["role"] : undefined;
      const model = typeof rec["model"] === "string" ? rec["model"] : undefined;
      return {
        sessionId:
          typeof rec["sessionId"] === "string" ? rec["sessionId"] : "default",
        conversationId:
          typeof rec["conversationId"] === "string"
            ? rec["conversationId"]
            : "root",
        project:
          typeof rec["project"] === "string" ? rec["project"] : fallbackProject,
        ...(role !== undefined ? { role } : {}),
        ...(model !== undefined ? { model } : {}),
        source:
          typeof rec["source"] === "string"
            ? rec["source"]
            : "fts5_fallback",
        createdAt:
          typeof rec["createdAt"] === "string"
            ? rec["createdAt"]
            : fallbackCreatedAt,
      };
    }
  } catch {
    // fallback below
  }
  return buildProvenance(fallbackProject, {
    source: "fts5_fallback",
    createdAt: fallbackCreatedAt,
  });
}

function mapObservationRow(row: SqlRow): MemoryObservation {
  const project = readRowString(row, "project");
  const createdAt = readRowString(row, "created_at");
  const title = readRowNullableString(row, "title");
  const topicKey = readRowNullableString(row, "topic_key");
  const scoreVal = row["rank"];
  const score =
    typeof scoreVal === "number" && Number.isFinite(scoreVal)
      ? -scoreVal
      : undefined;

  return {
    id: readRowString(row, "id"),
    project,
    kind: readRowString(row, "kind"),
    ...(title !== undefined ? { title } : {}),
    content: readRowString(row, "content"),
    ...(topicKey !== undefined ? { topicKey } : {}),
    tags: parseJsonStringArray(readRowString(row, "tags_json")),
    provenance: parseProvenanceJson(
      readRowString(row, "provenance_json"),
      project,
      createdAt,
    ),
    contentSha256: readRowString(row, "content_sha256"),
    createdAt,
    updatedAt: readRowString(row, "updated_at"),
    ...(score !== undefined ? { score } : {}),
  };
}

function buildFts5MatchQuery(rawQuery: string): string | null {
  const tokens = rawQuery.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) {
    return null;
  }
  // Quote each token so FTS5 operators/punctuation never cause syntax errors;
  // OR allows multi-word queries while BM25 ranks documents with more hits higher.
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(" OR ");
}

export class Fts5MemoryStore {
  readonly dbPath: string;
  readonly project: string;
  readonly workspaceDir?: string;
  private readonly defaultProvenance?: Partial<MemoryProvenance>;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(options: Fts5MemoryStoreOptions) {
    this.dbPath = options.dbPath;
    this.project = resolveDefaultProject(options.project, options.workspaceDir);
    if (options.workspaceDir !== undefined) {
      this.workspaceDir = options.workspaceDir;
    }
    if (options.defaultProvenance !== undefined) {
      this.defaultProvenance = options.defaultProvenance;
    }
    if (options.dbPath !== ":memory:") {
      mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS local_fts_fallback (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        title TEXT,
        content TEXT NOT NULL,
        topic_key TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        provenance_json TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_local_fts_project_topic_key
        ON local_fts_fallback(project, topic_key)
        WHERE topic_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_local_fts_project_rowid
        ON local_fts_fallback(project, rowid);

      CREATE VIRTUAL TABLE IF NOT EXISTS local_fts_fallback_fts USING fts5(
        title,
        content,
        tags_json,
        topic_key,
        content='local_fts_fallback',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS local_fts_fallback_ai AFTER INSERT ON local_fts_fallback BEGIN
        INSERT INTO local_fts_fallback_fts(rowid, title, content, tags_json, topic_key)
        VALUES (new.rowid, coalesce(new.title, ''), new.content, new.tags_json, coalesce(new.topic_key, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS local_fts_fallback_ad AFTER DELETE ON local_fts_fallback BEGIN
        INSERT INTO local_fts_fallback_fts(local_fts_fallback_fts, rowid, title, content, tags_json, topic_key)
        VALUES ('delete', old.rowid, coalesce(old.title, ''), old.content, old.tags_json, coalesce(old.topic_key, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS local_fts_fallback_au AFTER UPDATE ON local_fts_fallback BEGIN
        INSERT INTO local_fts_fallback_fts(local_fts_fallback_fts, rowid, title, content, tags_json, topic_key)
        VALUES ('delete', old.rowid, coalesce(old.title, ''), old.content, old.tags_json, coalesce(old.topic_key, ''));
        INSERT INTO local_fts_fallback_fts(rowid, title, content, tags_json, topic_key)
        VALUES (new.rowid, coalesce(new.title, ''), new.content, new.tags_json, coalesce(new.topic_key, ''));
      END;

      CREATE TABLE IF NOT EXISTS local_session_summaries (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        reason TEXT,
        provenance_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_session_summaries_project
        ON local_session_summaries(project, created_at DESC);

      CREATE TABLE IF NOT EXISTS cognee_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        observation_id TEXT NOT NULL,
        project TEXT NOT NULL,
        topic_key TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cognee_outbox_status
        ON cognee_outbox(status, id);
    `);
  }

  getJournalMode(): string {
    const row = this.db.prepare("PRAGMA journal_mode;").get() as
      | SqlRow
      | undefined;
    if (!row) {
      return "";
    }
    return readRowString(row, "journal_mode");
  }

  currentProject(): CurrentProjectInfo {
    return {
      project: this.project,
      ...(this.workspaceDir !== undefined
        ? { workspaceDir: this.workspaceDir }
        : {}),
    };
  }

  getObservation(id: string): MemoryObservation | null {
    const row = this.db
      .prepare(
        `SELECT id, project, kind, title, content, topic_key, tags_json,
                provenance_json, content_sha256, created_at, updated_at
         FROM local_fts_fallback
         WHERE id = ?`,
      )
      .get(id) as SqlRow | undefined;
    return row ? mapObservationRow(row) : null;
  }

  getObservations(ids: readonly string[]): readonly MemoryObservation[] {
    const results: MemoryObservation[] = [];
    for (const id of ids) {
      const found = this.getObservation(id);
      if (found) {
        results.push(found);
      }
    }
    return results;
  }

  save(input: MemorySaveInput): MemoryObservation {
    assertObservationInputsSafe({
      content: input.content,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.topicKey !== undefined ? { topicKey: input.topicKey } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
    });

    const project = input.project ?? this.project;
    const now = new Date().toISOString();
    const provenance = buildProvenance(
      project,
      {
        source: "fts5_fallback",
        ...input.provenance,
      },
      {
        source: "fts5_fallback",
        ...this.defaultProvenance,
      },
    );
    const kind = input.kind ?? "note";
    const title = input.title ?? null;
    const topicKey = input.topicKey ?? null;
    const tagsJson = JSON.stringify(input.tags ? [...input.tags] : []);
    const provenanceJson = JSON.stringify(provenance);
    const contentSha256 = sha256Utf8(input.content);

    let observationId: string;
    let operation: "insert" | "upsert" = "insert";

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing =
        topicKey !== null
          ? (this.db
              .prepare(
                `SELECT id FROM local_fts_fallback WHERE project = ? AND topic_key = ?`,
              )
              .get(project, topicKey) as SqlRow | undefined)
          : undefined;

      if (existing) {
        observationId = readRowString(existing, "id");
        operation = "upsert";
        this.db
          .prepare(
            `UPDATE local_fts_fallback
             SET kind = ?, title = ?, content = ?, tags_json = ?,
                 provenance_json = ?, content_sha256 = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            kind,
            title,
            input.content,
            tagsJson,
            provenanceJson,
            contentSha256,
            now,
            observationId,
          );
      } else {
        observationId = `obs_${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO local_fts_fallback (
               id, project, kind, title, content, topic_key, tags_json,
               provenance_json, content_sha256, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            observationId,
            project,
            kind,
            title,
            input.content,
            topicKey,
            tagsJson,
            provenanceJson,
            contentSha256,
            now,
            now,
          );
      }

      const outboxPayload = JSON.stringify({
        type: "observation",
        operation,
        id: observationId,
        project,
        kind,
        title,
        topicKey,
        contentSha256,
        provenance,
      });
      this.db
        .prepare(
          `INSERT INTO cognee_outbox (
             observation_id, project, topic_key, payload_json, status, created_at
           ) VALUES (?, ?, ?, ?, 'pending', ?)`,
        )
        .run(observationId, project, topicKey, outboxPayload, now);

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    // Post-save UTF-8 byte-for-byte integrity verification.
    const verified = this.getObservation(observationId);
    verifyUtf8BytesEqual(observationId, input.content, verified?.content);
    if (!verified) {
      throw new Error(`Unexpected missing observation '${observationId}'`);
    }
    return verified;
  }

  search(input: MemorySearchInput): readonly MemoryObservation[] {
    const project = input.project ?? this.project;
    const limit = Math.max(1, Math.min(input.limit ?? 10, 100));
    const matchExpr = buildFts5MatchQuery(input.query);

    if (matchExpr === null) {
      const rows = this.db
        .prepare(
          `SELECT id, project, kind, title, content, topic_key, tags_json,
                  provenance_json, content_sha256, created_at, updated_at
           FROM local_fts_fallback
           WHERE project = ?
           ORDER BY rowid DESC
           LIMIT ?`,
        )
        .all(project, limit) as SqlRow[];
      return rows.map(mapObservationRow);
    }

    const rows = this.db
      .prepare(
        `SELECT o.id, o.project, o.kind, o.title, o.content, o.topic_key,
                o.tags_json, o.provenance_json, o.content_sha256,
                o.created_at, o.updated_at,
                bm25(local_fts_fallback_fts) AS rank
         FROM local_fts_fallback_fts
         JOIN local_fts_fallback o ON o.rowid = local_fts_fallback_fts.rowid
         WHERE local_fts_fallback_fts MATCH ? AND o.project = ?
         ORDER BY bm25(local_fts_fallback_fts) ASC, o.rowid DESC
         LIMIT ?`,
      )
      .all(matchExpr, project, limit) as SqlRow[];
    return rows.map(mapObservationRow);
  }

  timeline(input: MemoryTimelineInput): readonly MemoryObservation[] {
    const anchorRow = this.db
      .prepare(
        `SELECT rowid, id, project, kind, title, content, topic_key, tags_json,
                provenance_json, content_sha256, created_at, updated_at
         FROM local_fts_fallback
         WHERE id = ?`,
      )
      .get(input.anchorId) as SqlRow | undefined;

    if (!anchorRow) {
      return [];
    }

    const anchorRowId = readRowNumber(anchorRow, "rowid");
    const project = input.project ?? readRowString(anchorRow, "project");
    const before = Math.max(0, input.before ?? 3);
    const after = Math.max(0, input.after ?? 3);

    const beforeRows =
      before > 0
        ? ((this.db
            .prepare(
              `SELECT id, project, kind, title, content, topic_key, tags_json,
                      provenance_json, content_sha256, created_at, updated_at
               FROM local_fts_fallback
               WHERE project = ? AND rowid < ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(project, anchorRowId, before) as SqlRow[]).reverse())
        : [];

    const afterRows =
      after > 0
        ? (this.db
            .prepare(
              `SELECT id, project, kind, title, content, topic_key, tags_json,
                      provenance_json, content_sha256, created_at, updated_at
               FROM local_fts_fallback
               WHERE project = ? AND rowid > ?
               ORDER BY rowid ASC
               LIMIT ?`,
            )
            .all(project, anchorRowId, after) as SqlRow[])
        : [];

    return [
      ...beforeRows.map(mapObservationRow),
      mapObservationRow(anchorRow),
      ...afterRows.map(mapObservationRow),
    ];
  }

  saveSessionSummary(
    input: MemorySessionSummaryInput,
  ): MemorySessionSummaryRecord {
    assertContentSafe(input.summary, "session summary");
    if (input.reason !== undefined && input.reason.length > 0) {
      assertContentSafe(input.reason, "session summary reason");
    }

    const project = input.project ?? this.project;
    const now = new Date().toISOString();
    const provenance = buildProvenance(
      project,
      {
        source: "fts5_fallback",
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.conversationId !== undefined
          ? { conversationId: input.conversationId }
          : {}),
        ...input.provenance,
      },
      {
        source: "fts5_fallback",
        ...this.defaultProvenance,
      },
    );
    const id = `sum_${randomUUID()}`;
    const provenanceJson = JSON.stringify(provenance);
    const reason = input.reason ?? null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO local_session_summaries (
             id, project, session_id, conversation_id, summary, reason,
             provenance_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          project,
          provenance.sessionId,
          provenance.conversationId,
          input.summary,
          reason,
          provenanceJson,
          now,
        );

      const outboxPayload = JSON.stringify({
        type: "session_summary",
        id,
        project,
        sessionId: provenance.sessionId,
        conversationId: provenance.conversationId,
        reason,
        summarySha256: sha256Utf8(input.summary),
        provenance,
      });
      this.db
        .prepare(
          `INSERT INTO cognee_outbox (
             observation_id, project, topic_key, payload_json, status, created_at
           ) VALUES (?, ?, NULL, ?, 'pending', ?)`,
        )
        .run(id, project, outboxPayload, now);

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return {
      id,
      project,
      sessionId: provenance.sessionId,
      conversationId: provenance.conversationId,
      summary: input.summary,
      ...(reason !== null ? { reason } : {}),
      provenance,
      createdAt: now,
    };
  }

  listSessionSummaries(
    limit = 10,
    project?: string,
  ): readonly MemorySessionSummaryRecord[] {
    const resolvedProject = project ?? this.project;
    const bounded = Math.max(1, Math.min(limit, 100));
    const rows = this.db
      .prepare(
        `SELECT id, project, session_id, conversation_id, summary, reason,
                provenance_json, created_at
         FROM local_session_summaries
         WHERE project = ?
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(resolvedProject, bounded) as SqlRow[];

    return rows.map((row) => {
      const createdAt = readRowString(row, "created_at");
      const proj = readRowString(row, "project");
      const reason = readRowNullableString(row, "reason");
      return {
        id: readRowString(row, "id"),
        project: proj,
        sessionId: readRowString(row, "session_id"),
        conversationId: readRowString(row, "conversation_id"),
        summary: readRowString(row, "summary"),
        ...(reason !== undefined ? { reason } : {}),
        provenance: parseProvenanceJson(
          readRowString(row, "provenance_json"),
          proj,
          createdAt,
        ),
        createdAt,
      };
    });
  }

  listCogneeOutbox(limit = 50): readonly CogneeOutboxEntry[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .prepare(
        `SELECT id, observation_id, project, topic_key, payload_json, status, created_at
         FROM cognee_outbox
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(bounded) as SqlRow[];

    return rows.map((row) => ({
      id: readRowNumber(row, "id"),
      observationId: readRowString(row, "observation_id"),
      project: readRowString(row, "project"),
      topicKey: readRowNullableString(row, "topic_key") ?? null,
      payloadJson: readRowString(row, "payload_json"),
      status: readRowString(row, "status"),
      createdAt: readRowString(row, "created_at"),
    }));
  }

  /**
   * Expose the underlying `DatabaseSync` handle for advanced diagnostics/tests.
   */
  getDatabase(): DatabaseSync {
    return this.db;
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
