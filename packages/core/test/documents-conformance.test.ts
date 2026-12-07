import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  createFauxModels,
  createRegistry,
  fauxAssistantMessage,
  fauxText,
  GoalDoc,
  openSqliteHarness,
  RsiFrictionDoc,
  RsiSessionHarnessDoc,
} from "@harsi/core";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("durable document storage conformance", () => {
  it("persists RsiSessionHarnessDoc, RsiFrictionDoc, and GoalDoc across SQLite reopen and enforces fork rewind semantics", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "harsi-docs-"));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, "docs.sqlite");

    const createDocRegistry = () => createRegistry();

    const { models, faux } = createFauxModels();
    const model = faux.getModel();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Turn one ack")], { stopReason: "stop" }),
      fauxAssistantMessage([fauxText("Turn two ack")], { stopReason: "stop" }),
    ]);

    const { harness } = await openSqliteHarness(
      dbPath,
      {
        models,
        registry: createDocRegistry(),
      },
      BACKGROUND_CONTEXT,
    );

    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        instructions: "Conformance test",
      },
    });
    harness.resume();

    // Commit state v1 across all three documents.
    await harness.commit(async (tx) => {
      const sessionDoc = await tx.doc(RsiSessionHarnessDoc, root.id);
      sessionDoc.activeCommitSha = "sha-111";
      sessionDoc.tier1OverlayNotes.push("note-v1");
      sessionDoc.updatedAt = 1000;

      const frictionDoc = await tx.doc(RsiFrictionDoc, root.id);
      frictionDoc.events.push({
        id: "fr-1",
        kind: "tool_error",
        summary: "First friction event",
        timestamp: 1000,
      });

      const goalDoc = await tx.doc(GoalDoc, root.id);
      goalDoc.activeGoal = "Finish Phase 1";
      goalDoc.status = "active";
      goalDoc.updatedAt = 1000;
    }, BACKGROUND_CONTEXT);

    // Run turn 1 so an EntryId exists as a concrete fork point.
    const sub1 = await root.submit(
      { type: "input", content: "Turn 1" },
      BACKGROUND_CONTEXT,
    );
    await sub1.wait(BACKGROUND_CONTEXT);

    const ctxAfterTurn1 = await root.context(BACKGROUND_CONTEXT);
    const forkEntry = ctxAfterTurn1.entries.at(-1);
    expect(forkEntry).toBeDefined();
    if (!forkEntry) {
      throw new Error("Expected an entry after turn 1");
    }

    // Commit state v2 AFTER the fork entry.
    await harness.commit(async (tx) => {
      const sessionDoc = await tx.doc(RsiSessionHarnessDoc, root.id);
      sessionDoc.activeCommitSha = "sha-222";
      sessionDoc.tier1OverlayNotes.push("note-v2");
      sessionDoc.updatedAt = 2000;

      const frictionDoc = await tx.doc(RsiFrictionDoc, root.id);
      frictionDoc.events.push({
        id: "fr-2",
        kind: "eval_regression",
        summary: "Second friction event",
        timestamp: 2000,
      });

      const goalDoc = await tx.doc(GoalDoc, root.id);
      goalDoc.activeGoal = "Phase 2 stretch";
      goalDoc.status = "completed";
      goalDoc.updatedAt = 2000;
    }, BACKGROUND_CONTEXT);

    const sub2 = await root.submit(
      { type: "input", content: "Turn 2" },
      BACKGROUND_CONTEXT,
    );
    await sub2.wait(BACKGROUND_CONTEXT);

    await harness.close(BACKGROUND_CONTEXT);

    // Reopen SQLite and verify latest state persisted, historical snapshotAsOf works, and fork() honors semantics.
    const { models: reopenedModels } = createFauxModels();
    const { harness: reopenedHarness } = await openSqliteHarness(
      dbPath,
      {
        models: reopenedModels,
        registry: createDocRegistry(),
      },
      BACKGROUND_CONTEXT,
    );

    try {
      const reopenedRoot = await reopenedHarness.root(BACKGROUND_CONTEXT);

      const latestHarness = await reopenedHarness.snapshot(
        RsiSessionHarnessDoc,
        reopenedRoot.id,
        BACKGROUND_CONTEXT,
      );
      expect(latestHarness).toEqual({
        activeCommitSha: "sha-222",
        tier1OverlayNotes: ["note-v1", "note-v2"],
        updatedAt: 2000,
      });

      const latestFriction = await reopenedHarness.snapshot(
        RsiFrictionDoc,
        reopenedRoot.id,
        BACKGROUND_CONTEXT,
      );
      expect(latestFriction?.events).toHaveLength(2);

      const latestGoal = await reopenedHarness.snapshot(
        GoalDoc,
        reopenedRoot.id,
        BACKGROUND_CONTEXT,
      );
      expect(latestGoal).toEqual({
        activeGoal: "Phase 2 stretch",
        status: "completed",
        updatedAt: 2000,
      });

      // Historical snapshotAsOf at forkEntry must match v1.
      const asOfHarness = await reopenedHarness.snapshotAsOf(
        RsiSessionHarnessDoc,
        reopenedRoot.id,
        forkEntry.id,
        BACKGROUND_CONTEXT,
      );
      expect(asOfHarness).toEqual({
        activeCommitSha: "sha-111",
        tier1OverlayNotes: ["note-v1"],
        updatedAt: 1000,
      });

      // Fork conversation at forkEntry:
      // - RsiSessionHarnessDoc (fork: "asOf") -> rewinds to v1
      // - GoalDoc (fork: "asOf") -> rewinds to v1
      // - RsiFrictionDoc (history: "latest", fork: "initial") -> resets to initial()
      const forked = await reopenedRoot.fork(
        forkEntry.id,
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      const forkedHarness = await reopenedHarness.snapshot(
        RsiSessionHarnessDoc,
        forked.id,
        BACKGROUND_CONTEXT,
      );
      expect(forkedHarness).toEqual({
        activeCommitSha: "sha-111",
        tier1OverlayNotes: ["note-v1"],
        updatedAt: 1000,
      });

      const forkedGoal = await reopenedHarness.snapshot(
        GoalDoc,
        forked.id,
        BACKGROUND_CONTEXT,
      );
      expect(forkedGoal).toEqual({
        activeGoal: "Finish Phase 1",
        status: "active",
        updatedAt: 1000,
      });

      const forkedFriction = await reopenedHarness.snapshot(
        RsiFrictionDoc,
        forked.id,
        BACKGROUND_CONTEXT,
      );
      expect(forkedFriction ?? { events: [] }).toEqual({ events: [] });

      let txFrictionEvents: number | undefined;
      await reopenedHarness.commit(async (tx) => {
        const doc = await tx.doc(RsiFrictionDoc, forked.id);
        txFrictionEvents = doc.events.length;
      }, BACKGROUND_CONTEXT);
      expect(txFrictionEvents).toBe(0);
    } finally {
      await reopenedHarness.close(BACKGROUND_CONTEXT);
    }
  });
});
