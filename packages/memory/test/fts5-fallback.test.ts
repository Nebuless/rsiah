import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryStore,
  Fts5MemoryStore,
  MemoryPostSaveVerificationError,
  MemorySafetyError,
  sha256Utf8,
} from "@harsi/memory";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("AC 3: SQLite FTS5 local fallback, WAL mode, topicKey upsert, and cognee_outbox", () => {
  it("falls back to fts5_fallback when Engram is absent, unreachable, or < 3.7.2", async () => {
    // 1. Absent engramUrl
    const noUrlStore = await createMemoryStore({ project: "harsi" });
    expect(noUrlStore.activeBackend).toBe("fts5_fallback");
    noUrlStore.close();

    // 2. Unreachable engramUrl
    const unreachableStore = await createMemoryStore({
      engramUrl: "http://127.0.0.1:1",
      engramTimeoutMs: 250,
      project: "harsi",
    });
    expect(unreachableStore.activeBackend).toBe("fts5_fallback");
    expect(unreachableStore.diagnostics.fallbackReason).toContain("unreachable");
    unreachableStore.close();

    // 3. Incompatible (< 3.7.2) Engram server
    const oldServer = createServer((req, res) => {
      if (req.url === "/compatibility") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "3.7.1" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      oldServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = oldServer.address() as AddressInfo;

    try {
      const oldStore = await createMemoryStore({
        engramUrl: `http://127.0.0.1:${addr.port}`,
        project: "harsi",
      });
      expect(oldStore.activeBackend).toBe("fts5_fallback");
      expect(oldStore.diagnostics.engramVersion).toBe("3.7.1");
      expect(oldStore.diagnostics.fallbackReason).toContain("3.7.2");
      oldStore.close();
    } finally {
      await new Promise<void>((resolve, reject) =>
        oldServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("supports WAL mode, BM25 search, timeline, exact get, cross-session topicKey upsert, summaries, and cognee_outbox", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "harsi-fts5-"));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, "sessions", "memory.sqlite");

    // Session 1
    const store1 = await createMemoryStore({
      dbPath,
      project: "harsi",
      defaultProvenance: {
        sessionId: "s1",
        conversationId: "c1",
        role: "builder",
      },
    });
    expect(store1.activeBackend).toBe("fts5_fallback");
    expect(store1.fts5Store.getJournalMode().toLowerCase()).toBe("wal");

    const obs1 = await store1.save({
      kind: "note",
      title: "FTS5 Configuration",
      content: "Use SQLite WAL mode and porter unicode61 tokenizer for local fallback.",
      tags: ["sqlite", "fts5"],
    });
    const obs2 = await store1.save({
      kind: "decision",
      title: "Cache Strategy v1",
      content: "Keep Tier-1 and Tier-2 system prompt sections byte-stable.",
      topicKey: "cache:prompt-stability",
      tags: ["cache"],
    });
    const obs3 = await store1.save({
      kind: "note",
      title: "Sandbox Check",
      content: "Linux bubblewrap isolation runs Python worker with read-only root.",
      tags: ["sandbox"],
    });
    store1.close();

    // Session 2 reopens the same SQLite DB and upserts `cache:prompt-stability`
    const store2 = await createMemoryStore({
      dbPath,
      project: "harsi",
      defaultProvenance: {
        sessionId: "s2",
        conversationId: "c2",
        role: "reviewer",
      },
    });

    const obs2Updated = await store2.save({
      kind: "decision",
      title: "Cache Strategy v2",
      content: "Keep Tier-1/Tier-2 stable AND append dynamic state after the cache boundary.",
      topicKey: "cache:prompt-stability",
      tags: ["cache", "kv"],
    });

    expect(obs2Updated.id).toBe(obs2.id);
    expect(obs2Updated.provenance.sessionId).toBe("s2");
    expect(obs2Updated.provenance.conversationId).toBe("c2");
    expect(obs2Updated.contentSha256).toBe(sha256Utf8(obs2Updated.content));

    // BM25 search finds updated content (and handles punctuation safely).
    const hits = await store2.search({ query: "cache-boundary Tier-1!", limit: 5 });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]?.id).toBe(obs2.id);
    expect(hits[0]?.content).toContain("dynamic state");

    // Exact getObservation(id) & timeline
    const fetched = await store2.getObservation(obs2.id);
    expect(fetched?.content).toBe(obs2Updated.content);

    const timeline = await store2.timeline({
      anchorId: obs2.id,
      before: 1,
      after: 1,
    });
    expect(timeline.map((o) => o.id)).toEqual([obs1.id, obs2.id, obs3.id]);

    // Session summary + cognee_outbox verification
    const summary = await store2.saveSessionSummary({
      summary: "Completed cache stability review and verified SQLite fallback.",
      reason: "manual",
    });
    const summaries = await store2.listSessionSummaries(5);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.id).toBe(summary.id);

    const outbox = store2.listCogneeOutbox(20);
    // 3 inserts + 1 upsert + 1 session summary = 5 outbox entries
    expect(outbox).toHaveLength(5);
    expect(outbox.every((row) => row.status === "pending")).toBe(true);
    expect(outbox[3]?.observationId).toBe(obs2.id);
    expect(outbox[3]?.topicKey).toBe("cache:prompt-stability");
    expect(JSON.parse(outbox[3]!.payloadJson)).toMatchObject({
      type: "observation",
      operation: "upsert",
      id: obs2.id,
    });
    expect(outbox[4]?.observationId).toBe(summary.id);
    expect(JSON.parse(outbox[4]!.payloadJson)).toMatchObject({
      type: "session_summary",
      id: summary.id,
    });

    // scanContent() blocks secrets in FTS5 store as well.
    expect(() =>
      store2.fts5Store.save({
        content: "ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      }),
    ).toThrow(MemorySafetyError);

    store2.close();
  });

  it("throws MemoryPostSaveVerificationError if SQLite read-back content is corrupted", () => {
    const store = new Fts5MemoryStore({
      dbPath: ":memory:",
      project: "harsi",
    });
    // Drop FTS sync triggers and install a trigger that mutates stored content silently
    // to test post-save UTF-8 byte verification.
    store.getDatabase().exec(`
      DROP TRIGGER local_fts_fallback_ai;
      DROP TRIGGER local_fts_fallback_au;
      CREATE TRIGGER corrupt_on_insert AFTER INSERT ON local_fts_fallback BEGIN
        UPDATE local_fts_fallback SET content = substr(new.content, 1, 3) WHERE id = new.id;
      END;
    `);

    expect(() =>
      store.save({ content: "This payload should be verified byte-for-byte." }),
    ).toThrow(MemoryPostSaveVerificationError);

    store.close();
  });
});
