import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import {
  type Context,
  type ConversationId,
  defineDoc,
  defineTask,
  defineTool,
  GenerationTask,
  hook,
  hookTask,
  type HookRegistration,
  type JsonObject,
  type JsonValue,
  LiveDoc,
  obj,
  opt,
  num,
  RsiSessionHarnessDoc,
  str,
  type Task,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
  unknown,
} from "@harsi/core";
import {
  classifyHarnessDiff,
  guardToolPath,
  scanContent,
} from "@harsi/guardrails";
import { synthesizeSkill } from "@harsi/memory";

export const MAX_TIER1_OVERLAY_CHARS = 1_200 as const;

export type RsiOverlaySnapshot = {
  [key: string]: JsonValue;
  snapId: string;
  entryId: string | null;
  notes: string[];
  keyedNotes: Record<string, string>;
  observation: string | null;
  createdAt: number;
};

export type RsiPendingOverlay = {
  [key: string]: JsonValue;
  id: string;
  key: string | null;
  note: string;
  observation: string;
  queuedAt: number;
};

export type RsiFastLoopState = {
  [key: string]: JsonValue;
  snapshots: RsiOverlaySnapshot[];
  activeSnapshotId: string | null;
  pendingOverlays: RsiPendingOverlay[];
  status: string;
  lastTaskId: string | null;
  lastError: string | null;
  seq: number;
  updatedAt: number;
};

export const RsiFastLoopDoc = defineDoc<RsiFastLoopState>({
  kind: "harsi.rsi.fast_loop",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({
    snapshots: [],
    activeSnapshotId: null,
    pendingOverlays: [],
    status: "idle",
    lastTaskId: null,
    lastError: null,
    seq: 0,
    updatedAt: 0,
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 10,
});

export type RefinePlanTaskInput = {
  readonly conversationId: number;
  readonly observation: string;
  readonly candidateNote?: string;
  readonly key?: string;
  readonly sourceEntryId?: string;
};

export type RefinePlanTaskState = {
  readonly phase: "run";
};

export type RefinePlanTaskResult = {
  readonly snapId: string | null;
  readonly staged: boolean;
  readonly applied: boolean;
  readonly note: string | null;
  readonly rejectedReason: string | null;
};

export type BoundaryOverlayTaskInput = {
  readonly conversationId: number;
  readonly entryId?: string;
};

export type BoundaryOverlayTaskState = {
  readonly phase: "run";
};

export type BoundaryOverlayTaskResult = {
  readonly appliedCount: number;
  readonly snapId: string | null;
};

export interface FastLoopOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly role?: string;
  readonly configuredGatePaths?: readonly string[];
  readonly maxOverlayChars?: number;
  readonly proposeOverlay?: (observation: string) => Promise<string> | string;
}

export interface FastLoopArtifacts {
  readonly refinePlanTask: Task<
    RefinePlanTaskInput,
    RefinePlanTaskState,
    RefinePlanTaskResult,
    Record<string, never>
  >;
  readonly boundaryOverlayTask: Task<
    BoundaryOverlayTaskInput,
    BoundaryOverlayTaskState,
    BoundaryOverlayTaskResult,
    Record<string, never>
  >;
  readonly tools: readonly ToolRegistration[];
  readonly generationHook: HookRegistration;
  readonly namespaceHandlers: Readonly<
    Record<
      string,
      (
        args: Record<string, unknown>,
        api: ToolExecutionApi,
        context: Context,
      ) => Promise<unknown>
    >
  >;
  readonly rollbackSnapshot: (
    tx: Tx,
    conversationId: ConversationId,
    snapId: string | undefined,
    now: number,
  ) => Promise<{
    readonly ok: boolean;
    readonly snapId: string | null;
    readonly notes: readonly string[];
  }>;
}

function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = toJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

function toJsonObject(record: Record<string, unknown>): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) {
      out[k] = toJsonValue(v);
    }
  }
  return out;
}

function serializeObservation(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (raw === undefined || raw === null) {
    return "";
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function buildDefaultOverlayNote(observation: string, maxOverlayChars: number): string {
  const collapsed = observation.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return "Verify workspace paths, symbols, and tool signatures before retrying.";
  }
  const budget = Math.min(280, maxOverlayChars);
  const prefix = "Guard against observed error: ";
  const sliceLen = Math.max(24, budget - prefix.length);
  const clipped =
    collapsed.length > sliceLen ? `${collapsed.slice(0, sliceLen - 3)}...` : collapsed;
  return `${prefix}${clipped}`;
}

export function totalOverlayChars(notes: readonly string[]): number {
  if (notes.length === 0) {
    return 0;
  }
  return notes.join("\n").length;
}

function normalizeSkillSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function mergeNoteList(
  existingNotes: readonly string[],
  existingKeyed: Readonly<Record<string, string>>,
  note: string,
  key?: string,
): {
  readonly notes: string[];
  readonly keyedNotes: Record<string, string>;
} {
  const cleanNote = note.trim();
  const nextKeyed: Record<string, string> = { ...existingKeyed };

  if (key && key.trim().length > 0) {
    const cleanKey = key.trim();
    const formatted = `[${cleanKey}] ${cleanNote}`;
    const prevFormatted = nextKeyed[cleanKey];
    nextKeyed[cleanKey] = formatted;

    const nextNotes = [...existingNotes];
    if (prevFormatted !== undefined) {
      const idx = nextNotes.indexOf(prevFormatted);
      if (idx >= 0) {
        nextNotes[idx] = formatted;
        return { notes: nextNotes, keyedNotes: nextKeyed };
      }
    }
    if (!nextNotes.includes(formatted)) {
      nextNotes.push(formatted);
    }
    return { notes: nextNotes, keyedNotes: nextKeyed };
  }

  const nextNotes = [...existingNotes];
  if (!nextNotes.includes(cleanNote)) {
    nextNotes.push(cleanNote);
  }
  return { notes: nextNotes, keyedNotes: nextKeyed };
}

function formatSnapId(seq: number): string {
  return `snap_${String(seq).padStart(4, "0")}`;
}

function applyNotesCommit(
  fastDoc: RsiFastLoopState,
  sessionDoc: {
    activeCommitSha: string | null;
    tier1OverlayNotes: string[];
    updatedAt: number;
  },
  entries: readonly {
    readonly note: string;
    readonly key?: string;
    readonly observation?: string;
  }[],
  now: number,
  maxOverlayChars: number,
  entryId?: string,
): {
  readonly snapId: string | null;
  readonly rejectedReason: string | null;
} {
  const latestKeyed =
    fastDoc.snapshots.length > 0
      ? fastDoc.snapshots[fastDoc.snapshots.length - 1]!.keyedNotes
      : {};
  let notes: string[] = [...sessionDoc.tier1OverlayNotes];
  let keyed: Record<string, string> = { ...latestKeyed };
  let lastObservation: string | undefined;

  for (const item of entries) {
    const scan = scanContent(item.note);
    if (!scan.clean) {
      const cats = [...new Set(scan.findings.map((f) => f.category))].join(", ");
      const reason = `UNSAFE_OVERLAY_CONTENT: ${cats}`;
      fastDoc.status = "failed";
      fastDoc.lastError = reason;
      fastDoc.updatedAt = now;
      return { snapId: null, rejectedReason: reason };
    }

    const merged = mergeNoteList(notes, keyed, item.note, item.key);
    if (totalOverlayChars(merged.notes) > maxOverlayChars) {
      const reason = `OVERLAY_SIZE_EXCEEDED: ${totalOverlayChars(merged.notes)} > ${maxOverlayChars}`;
      fastDoc.status = "failed";
      fastDoc.lastError = reason;
      fastDoc.updatedAt = now;
      return { snapId: null, rejectedReason: reason };
    }

    notes = merged.notes;
    keyed = merged.keyedNotes;
    if (item.observation !== undefined) {
      lastObservation = item.observation;
    }
  }

  // Record initial baseline snapshot before first overlay if absent.
  if (fastDoc.snapshots.length === 0) {
    fastDoc.seq += 1;
    fastDoc.snapshots = [
      {
        snapId: formatSnapId(fastDoc.seq),
        entryId: null,
        notes: [...sessionDoc.tier1OverlayNotes],
        keyedNotes: {},
        observation: null,
        createdAt: now,
      },
    ];
  }

  fastDoc.seq += 1;
  const snapId = formatSnapId(fastDoc.seq);
  const nextSnapshot: RsiOverlaySnapshot = {
    snapId,
    entryId: entryId ?? null,
    notes: [...notes],
    keyedNotes: { ...keyed },
    observation: lastObservation ?? null,
    createdAt: now,
  };

  fastDoc.snapshots = [...fastDoc.snapshots, nextSnapshot];
  fastDoc.activeSnapshotId = snapId;
  fastDoc.status = "applied";
  fastDoc.lastError = null;
  fastDoc.updatedAt = now;

  sessionDoc.tier1OverlayNotes = [...notes];
  sessionDoc.updatedAt = now;

  return { snapId, rejectedReason: null };
}

export function overlayKey(raw: string, index: number): string {
  return /^\[([^\]]+)\]\s*/.exec(raw)?.[1]?.trim() || `note-${index + 1}`;
}

export function editOverlayNote(fastDoc: RsiFastLoopState, sessionDoc: { tier1OverlayNotes: string[]; updatedAt: number }, key: string, content: string | null, now: number): void {
  const notes = [...sessionDoc.tier1OverlayNotes];
  const index = notes.findIndex((note, i) => overlayKey(note, i) === key);
  if (index < 0) throw new Error(`Session overlay note not found: ${key}`);
  const keyed = { ...(fastDoc.snapshots.at(-1)?.keyedNotes ?? {}) };
  if (fastDoc.snapshots.length === 0) {
    fastDoc.seq += 1;
    fastDoc.snapshots = [{ snapId: formatSnapId(fastDoc.seq), entryId: null, notes: [...notes], keyedNotes: { ...keyed }, observation: null, createdAt: now }];
  }
  if (content === null) { notes.splice(index, 1); delete keyed[key]; }
  else { notes[index] = `[${key}] ${content}`; keyed[key] = notes[index]!; }
  fastDoc.seq += 1;
  const snapId = formatSnapId(fastDoc.seq);
  fastDoc.snapshots = [...fastDoc.snapshots, { snapId, entryId: null, notes: [...notes], keyedNotes: keyed, observation: null, createdAt: now }];
  fastDoc.activeSnapshotId = snapId;
  fastDoc.status = "applied";
  fastDoc.lastError = null;
  fastDoc.updatedAt = now;
  sessionDoc.tier1OverlayNotes = notes;
  sessionDoc.updatedAt = now;
}

async function listHarnessFilesRecursive(
  harnessDir: string,
  role: string | undefined,
  kind?: string,
): Promise<readonly { readonly path: string; readonly tier: 1 | 2 | 3; readonly bytes: number }[]> {
  const results: { readonly path: string; readonly tier: 1 | 2 | 3; readonly bytes: number }[] = [];

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (rel === ".git" || rel.startsWith(".git/")) {
        continue;
      }
      // Strict SIM isolation: non-optimizer roles never see `sim/` entries.
      if ((rel === "sim" || rel.startsWith("sim/")) && role !== "optimizer") {
        continue;
      }
      const abs = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        if (kind && !rel.startsWith(`${kind}/`) && rel !== kind) {
          continue;
        }
        const info = await lstat(abs);
        const classification = classifyHarnessDiff({
          entries: [{ path: rel, changeType: "modify", patch: "" }],
        });
        results.push({ path: rel, tier: classification.tier, bytes: info.size });
      }
    }
  }

  await walk(harnessDir, "");
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

export function createFastLoopArtifacts(options: FastLoopOptions): FastLoopArtifacts {
  const piHome = path.resolve(options.piHome);
  const workspaceDir = path.resolve(options.workspaceDir);
  const harnessDir = path.join(piHome, "harness");
  const maxOverlayChars = options.maxOverlayChars ?? MAX_TIER1_OVERLAY_CHARS;

  const rollbackSnapshot = async (
    tx: Tx,
    conversationId: ConversationId,
    snapId: string | undefined,
    now: number,
  ): Promise<{
    readonly ok: boolean;
    readonly snapId: string | null;
    readonly notes: readonly string[];
  }> => {
    const fastDoc = await tx.doc(RsiFastLoopDoc, conversationId);
    const sessionDoc = await tx.doc(RsiSessionHarnessDoc, conversationId);

    if (fastDoc.snapshots.length === 0) {
      sessionDoc.tier1OverlayNotes = [];
      sessionDoc.updatedAt = now;
      fastDoc.activeSnapshotId = null;
      fastDoc.pendingOverlays = [];
      fastDoc.status = "idle";
      fastDoc.updatedAt = now;
      return { ok: true, snapId: null, notes: [] };
    }

    let targetIndex = -1;
    if (snapId && snapId.trim().length > 0) {
      targetIndex = fastDoc.snapshots.findIndex((s) => s.snapId === snapId.trim());
      if (targetIndex < 0) {
        throw new Error(`Unknown refine snapshot id: '${snapId}'`);
      }
    } else {
      const activeIdx = fastDoc.activeSnapshotId
        ? fastDoc.snapshots.findIndex((s) => s.snapId === fastDoc.activeSnapshotId)
        : fastDoc.snapshots.length - 1;
      targetIndex = Math.max(0, activeIdx - 1);
    }

    const target = fastDoc.snapshots[targetIndex]!;
    fastDoc.snapshots = fastDoc.snapshots.slice(0, targetIndex + 1);
    fastDoc.activeSnapshotId = target.snapId;
    fastDoc.pendingOverlays = [];
    fastDoc.status = "rolled_back";
    fastDoc.lastError = null;
    fastDoc.updatedAt = now;

    sessionDoc.tier1OverlayNotes = [...target.notes];
    sessionDoc.updatedAt = now;

    return {
      ok: true,
      snapId: target.snapId,
      notes: [...target.notes],
    };
  };

  const refinePlanTask = defineTask<
    RefinePlanTaskInput,
    RefinePlanTaskState,
    RefinePlanTaskResult,
    Record<string, never>
  >({
    name: "harsi.rsi.refine_plan",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const obs = task.input.observation;
        let proposedNote = task.input.candidateNote?.trim();

        if (!proposedNote) {
          proposedNote = options.proposeOverlay
            ? (await options.proposeOverlay(obs)).trim()
            : buildDefaultOverlayNote(obs, maxOverlayChars);
        }

        if (proposedNote.length === 0) {
          await runtime.commit(async (tx) => {
            const convId =
              task.conversationId ?? (task.input.conversationId as ConversationId);
            const fastDoc = await tx.doc(RsiFastLoopDoc, convId);
            fastDoc.status = "failed";
            fastDoc.lastError = "EMPTY_OVERLAY_NOTE";
            fastDoc.lastTaskId = String(task.id);
            fastDoc.updatedAt = runtime.now();
            return {
              status: "terminal" as const,
              outcome: {
                status: "completed" as const,
                result: {
                  snapId: null,
                  staged: false,
                  applied: false,
                  note: null,
                  rejectedReason: "EMPTY_OVERLAY_NOTE",
                },
              },
            };
          }, context);
          return;
        }

        const scan = scanContent(proposedNote);
        if (!scan.clean) {
          const cats = [...new Set(scan.findings.map((f) => f.category))].join(", ");
          const reason = `UNSAFE_OVERLAY_CONTENT: ${cats}`;
          await runtime.commit(async (tx) => {
            const convId =
              task.conversationId ?? (task.input.conversationId as ConversationId);
            const fastDoc = await tx.doc(RsiFastLoopDoc, convId);
            fastDoc.status = "failed";
            fastDoc.lastError = reason;
            fastDoc.lastTaskId = String(task.id);
            fastDoc.updatedAt = runtime.now();
            return {
              status: "terminal" as const,
              outcome: {
                status: "completed" as const,
                result: {
                  snapId: null,
                  staged: false,
                  applied: false,
                  note: null,
                  rejectedReason: reason,
                },
              },
            };
          }, context);
          return;
        }

        if (proposedNote.length > maxOverlayChars) {
          const reason = `OVERLAY_SIZE_EXCEEDED: ${proposedNote.length} > ${maxOverlayChars}`;
          await runtime.commit(async (tx) => {
            const convId =
              task.conversationId ?? (task.input.conversationId as ConversationId);
            const fastDoc = await tx.doc(RsiFastLoopDoc, convId);
            fastDoc.status = "failed";
            fastDoc.lastError = reason;
            fastDoc.lastTaskId = String(task.id);
            fastDoc.updatedAt = runtime.now();
            return {
              status: "terminal" as const,
              outcome: {
                status: "completed" as const,
                result: {
                  snapId: null,
                  staged: false,
                  applied: false,
                  note: null,
                  rejectedReason: reason,
                },
              },
            };
          }, context);
          return;
        }

        await runtime.commit(async (tx) => {
          const convId =
            task.conversationId ?? (task.input.conversationId as ConversationId);
          const now = runtime.now();
          const live = await tx.doc(LiveDoc, convId);
          const fastDoc = await tx.doc(RsiFastLoopDoc, convId);
          const sessionDoc = await tx.doc(RsiSessionHarnessDoc, convId);

          fastDoc.lastTaskId = String(task.id);

          if (live.run !== undefined && live.run.afterRun === undefined) {
            const pendingItem: RsiPendingOverlay = {
              id: `ov_${String(fastDoc.seq + fastDoc.pendingOverlays.length + 1)}`,
              key: task.input.key ?? null,
              note: proposedNote,
              observation: obs,
              queuedAt: now,
            };
            fastDoc.pendingOverlays = [...fastDoc.pendingOverlays, pendingItem];
            fastDoc.status = "staged";
            fastDoc.lastError = null;
            fastDoc.updatedAt = now;
            return {
              status: "terminal" as const,
              outcome: {
                status: "completed" as const,
                result: {
                  snapId: null,
                  staged: true,
                  applied: false,
                  note: proposedNote,
                  rejectedReason: null,
                },
              },
            };
          }

          const applied = applyNotesCommit(
            fastDoc,
            sessionDoc,
            [
              {
                note: proposedNote,
                ...(task.input.key !== undefined ? { key: task.input.key } : {}),
                observation: obs,
              },
            ],
            now,
            maxOverlayChars,
            task.input.sourceEntryId,
          );
          return {
            status: "terminal" as const,
            outcome: {
              status: "completed" as const,
              result: {
                snapId: applied.snapId,
                staged: false,
                applied: applied.rejectedReason === null,
                note: applied.rejectedReason === null ? proposedNote : null,
                rejectedReason: applied.rejectedReason,
              },
            },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        async () => ({
          status: "terminal" as const,
          outcome: { status: "aborted" as const },
        }),
        context,
      );
    },
  });

  const boundaryOverlayTask = defineTask<
    BoundaryOverlayTaskInput,
    BoundaryOverlayTaskState,
    BoundaryOverlayTaskResult,
    Record<string, never>
  >({
    name: "harsi.rsi.apply_overlay_boundary",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        await runtime.commit(async (tx) => {
          const convId =
            task.conversationId ?? (task.input.conversationId as ConversationId);
          const now = runtime.now();
          const fastDoc = await tx.doc(RsiFastLoopDoc, convId);
          const sessionDoc = await tx.doc(RsiSessionHarnessDoc, convId);

          const pending = [...fastDoc.pendingOverlays];
          if (pending.length === 0) {
            return {
              status: "terminal" as const,
              outcome: {
                status: "completed" as const,
                result: {
                  appliedCount: 0,
                  snapId: fastDoc.activeSnapshotId ?? null,
                },
              },
            };
          }

          fastDoc.pendingOverlays = [];
          const res = applyNotesCommit(
            fastDoc,
            sessionDoc,
            pending.map((p) => ({
              note: p.note,
              ...(p.key !== null ? { key: p.key } : {}),
              observation: p.observation,
            })),
            now,
            maxOverlayChars,
            task.input.entryId,
          );

          return {
            status: "terminal" as const,
            outcome: {
              status: "completed" as const,
              result: {
                appliedCount: res.rejectedReason === null ? pending.length : 0,
                snapId: res.snapId,
              },
            },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        async () => ({
          status: "terminal" as const,
          outcome: { status: "aborted" as const },
        }),
        context,
      );
    },
  });

  const generationHook = hook(GenerationTask, {
    afterTools: async (_assistant, results, api, context) => {
      const fastDoc = await api.snapshot(RsiFastLoopDoc, api.conversationId, context);
      if (!fastDoc || fastDoc.pendingOverlays.length === 0) {
        return { tasks: [] };
      }
      const lastResultId = results[results.length - 1];
      return {
        tasks: [
          hookTask(boundaryOverlayTask, {
            conversationId: Number(api.conversationId),
            ...(lastResultId !== undefined ? { entryId: String(lastResultId) } : {}),
          }),
        ],
      };
    },
    afterRun: async (run, api, context) => {
      const fastDoc = await api.snapshot(RsiFastLoopDoc, api.conversationId, context);
      if (!fastDoc || fastDoc.pendingOverlays.length === 0) {
        return { tasks: [] };
      }
      return {
        tasks: [
          hookTask(boundaryOverlayTask, {
            conversationId: Number(api.conversationId),
            entryId: String(run.last),
          }),
        ],
      };
    },
  });

  const executeRefineRun = async (
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const observation = serializeObservation(args.observation ?? args.obs);
    if (!observation) {
      throw new Error("refine.run requires a non-empty observation");
    }
    const candidateNote =
      typeof args.candidateNote === "string" ? args.candidateNote : undefined;
    const key = typeof args.key === "string" ? args.key : undefined;

    const taskId = await api.createTask(
      refinePlanTask,
      {
        conversationId: Number(api.conversationId),
        observation,
        ...(candidateNote !== undefined ? { candidateNote } : {}),
        ...(key !== undefined ? { key } : {}),
      },
      {
        ownership: { kind: "conversation" },
        background: true,
      },
      context,
    );

    return {
      taskId: String(taskId),
      status: "queued",
      nonBlocking: true,
    };
  };

  const executeRefineStatus = async (
    _args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const fastDoc = await api.snapshot(RsiFastLoopDoc, api.conversationId, context);
    const sessionDoc = await api.snapshot(RsiSessionHarnessDoc, api.conversationId, context);
    const notes = sessionDoc?.tier1OverlayNotes ?? [];
    return toJsonObject({
      status: fastDoc?.status ?? "idle",
      activeSnapshotId: fastDoc?.activeSnapshotId ?? null,
      pendingCount: fastDoc?.pendingOverlays.length ?? 0,
      overlayNotes: notes,
      totalOverlayChars: totalOverlayChars(notes),
      maxOverlayChars,
      snapshots: (fastDoc?.snapshots ?? []).map((s) => ({
        snapId: s.snapId,
        ...(s.entryId !== null ? { entryId: s.entryId } : {}),
        noteCount: s.notes.length,
        createdAt: s.createdAt,
      })),
      lastTaskId: fastDoc?.lastTaskId ?? null,
      lastError: fastDoc?.lastError ?? null,
    });
  };

  const executeRefineRollback = async (
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const rawSnapId =
      typeof args.snapId === "string"
        ? args.snapId
        : typeof args.snap_id === "string"
          ? args.snap_id
          : undefined;
    const result = await api.commit(
      (tx) => rollbackSnapshot(tx, api.conversationId, rawSnapId, api.now()),
      context,
    );
    return toJsonObject({
      ok: result.ok,
      rolledBackTo: result.snapId,
      notes: result.notes,
    });
  };

  const executeHarnessList = async (
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const kind =
      typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : undefined;
    const sessionDoc = await api.snapshot(RsiSessionHarnessDoc, api.conversationId, context);
    const overlayNotes = sessionDoc?.tier1OverlayNotes ?? [];
    const overlayItems = overlayNotes.map((raw, idx) => {
      const keyMatch = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(raw);
      const key = keyMatch?.[1]?.trim() || `note-${idx + 1}`;
      const content = keyMatch?.[2]?.trim() || raw;
      return {
        path: `session-overlay/${key}`,
        kind: "prompt-note",
        scope: "session",
        key,
        section: "prompt-addenda",
        content,
      };
    });
    const isNotesOnlyKind =
      kind === "notes" ||
      kind === "prompt-notes" ||
      kind === "prompt-note" ||
      kind === "overlays";
    const files = isNotesOnlyKind
      ? []
      : await listHarnessFilesRecursive(harnessDir, options.role, kind);
    const items =
      kind === undefined || isNotesOnlyKind
        ? [...files, ...overlayItems]
        : files;
    return toJsonObject({
      items,
      activeCommitSha: sessionDoc?.activeCommitSha ?? null,
      tier1OverlayNotes: overlayNotes,
    });
  };

  const executeHarnessGet = async (
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const relPath = String(args.path ?? "").trim();
    if (!relPath) {
      throw new Error("harness.get requires a non-empty path");
    }
    const targetPath = path.resolve(harnessDir, relPath);
    if (!targetPath.startsWith(harnessDir + path.sep)) {
      throw new Error(`Invalid harness relative path: ${relPath}`);
    }
    const decision = guardToolPath({
      targetPath,
      action: "read",
      workspaceDir,
      piHome,
      ...(options.role !== undefined ? { role: options.role } : {}),
      ...(options.configuredGatePaths !== undefined
        ? { configuredGatePaths: options.configuredGatePaths }
        : {}),
    });
    if (!decision.allowed) {
      const codePrefix = decision.code ? `${decision.code}: ` : "";
      throw new Error(
        `${codePrefix}${decision.reason ?? "Blocked harness.get"}`,
      );
    }
    const content = await readFile(targetPath, "utf8");
    const classification = classifyHarnessDiff({
      entries: [{ path: relPath, changeType: "modify", patch: "" }],
    });
    return {
      path: relPath,
      content,
      tier: classification.tier,
    };
  };

  const executeHarnessUpsertPromptNote = async (
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const rawContent =
      typeof args.content === "string"
        ? args.content
        : typeof args.note === "string"
          ? args.note
          : "";
    const text = rawContent.trim();
    if (!text) {
      throw new Error("harness.upsert_prompt_note requires non-empty content or note");
    }
    const key =
      typeof args.key === "string" && args.key.trim() ? args.key.trim() : undefined;
    const sectionName =
      typeof args.section === "string" && args.section.trim()
        ? args.section.trim()
        : "prompt-addenda";

    const commitRes = await api.commit(async (tx) => {
      const now = api.now();
      const fastDoc = await tx.doc(RsiFastLoopDoc, api.conversationId);
      const sessionDoc = await tx.doc(RsiSessionHarnessDoc, api.conversationId);
      const res = applyNotesCommit(
        fastDoc,
        sessionDoc,
        [{ note: text, ...(key !== undefined ? { key } : {}) }],
        now,
        maxOverlayChars,
      );
      if (res.rejectedReason !== null) {
        throw new Error(res.rejectedReason);
      }
      return {
        snapId: res.snapId,
        notes: [...sessionDoc.tier1OverlayNotes],
      };
    }, context);

    return toJsonObject({
      ok: true,
      ...(key !== undefined ? { key } : {}),
      section: sectionName,
      snapId: commitRes.snapId,
      notes: commitRes.notes,
      totalChars: totalOverlayChars(commitRes.notes),
    });
  };

  const executeHarnessUpsertSkill = async (
    args: Record<string, unknown>,
    _api: ToolExecutionApi,
    _context: Context,
  ): Promise<JsonObject> => {
    const rawSlug =
      typeof args.slug === "string"
        ? args.slug
        : typeof args.name === "string"
          ? args.name
          : "";
    const slug = normalizeSkillSlug(rawSlug);
    if (!slug) {
      throw new Error("harness.upsert_skill requires a valid slug or name");
    }
    const content = typeof args.content === "string" ? args.content : "";
    if (!content.trim()) {
      throw new Error("harness.upsert_skill requires non-empty content");
    }
    const title =
      typeof args.title === "string" && args.title.trim()
        ? args.title.trim()
        : typeof args.name === "string" && args.name.trim()
          ? args.name.trim()
          : slug;
    const description =
      typeof args.description === "string" ? args.description : undefined;
    const threshold = typeof args.threshold === "number" ? args.threshold : undefined;

    const result = await synthesizeSkill({
      piHome,
      slug,
      title,
      content,
      ...(description !== undefined ? { description } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
    });

    return toJsonObject({
      ok: result.written,
      ...result,
    });
  };

  const executeHarnessDelete = async (
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<JsonObject> => {
    const relPath = String(args.path ?? "").trim();
    if (!relPath) {
      throw new Error("harness.delete requires a non-empty path");
    }
    const normalizedOverlay = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (normalizedOverlay.startsWith("session-overlay/")) {
      const classification = classifyHarnessDiff({ entries: [{ path: normalizedOverlay, changeType: "delete" }] });
      if (!classification.allowed || classification.tier !== 1) throw new Error("Invalid session overlay path");
      await api.commit(async (tx) => {
        editOverlayNote(await tx.doc(RsiFastLoopDoc, api.conversationId), await tx.doc(RsiSessionHarnessDoc, api.conversationId), normalizedOverlay.slice("session-overlay/".length), null, api.now());
      }, context);
      return { ok: true, path: normalizedOverlay, deleted: true };
    }
    const targetPath = path.resolve(harnessDir, relPath);
    if (!targetPath.startsWith(harnessDir + path.sep)) {
      throw new Error(`Invalid harness relative path: ${relPath}`);
    }

    const decision = guardToolPath({
      targetPath,
      action: "write",
      workspaceDir,
      piHome,
      ...(options.role !== undefined ? { role: options.role } : {}),
      ...(options.configuredGatePaths !== undefined
        ? { configuredGatePaths: options.configuredGatePaths }
        : {}),
    });
    if (!decision.allowed) {
      throw new Error(
        decision.reason ?? `Blocked harness.delete (${decision.code ?? "denied"})`,
      );
    }

    const normalizedRel = path.relative(harnessDir, targetPath).replace(/\\/g, "/");
    const classification = classifyHarnessDiff({
      entries: [{ path: normalizedRel, changeType: "delete", patch: "" }],
    });
    if (classification.tier === 3 || !classification.allowed) {
      throw new Error(
        `Blocked harness.delete: Tier-3 immutable path '${normalizedRel}' cannot be deleted`,
      );
    }

    await unlink(targetPath);
    return {
      ok: true,
      path: normalizedRel,
      deleted: true,
    };
  };

  const refineRunTool = defineTool({
    name: "refine.run",
    description:
      "Queue non-blocking fast-loop Tier-1 overlay refinement applied at the next turn boundary.",
    parameters: obj({
      observation: opt(unknown()),
      obs: opt(unknown()),
      candidateNote: opt(str()),
      key: opt(str()),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeRefineRun(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const refineStatusTool = defineTool({
    name: "refine.status",
    description: "Inspect fast-loop refinement task status and Tier-1 overlay snapshot history.",
    parameters: obj({}),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeRefineStatus(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const refineRollbackTool = defineTool({
    name: "refine.rollback",
    description: "Instantly roll back Tier-1 session overlay notes to a prior snapshot ID.",
    parameters: obj({
      snapId: opt(str()),
      snap_id: opt(str()),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeRefineRollback(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const harnessListTool = defineTool({
    name: "harness.list",
    description: "List Tier-1/Tier-2 harness files (excluding SIM for non-optimizer roles).",
    parameters: obj({
      kind: opt(str()),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeHarnessList(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const harnessGetTool = defineTool({
    name: "harness.get",
    description: "Read a guarded file from <piHome>/harness/.",
    parameters: obj({
      path: str({ minLength: 1 }),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeHarnessGet(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const harnessUpsertNoteTool = defineTool({
    name: "harness.upsert_prompt_note",
    description: "Upsert a bounded Tier-1 session prompt overlay note.",
    parameters: obj({
      key: opt(str()),
      content: opt(str()),
      note: opt(str()),
      section: opt(str()),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeHarnessUpsertPromptNote(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const harnessUpsertSkillTool = defineTool({
    name: "harness.upsert_skill",
    description: "Synthesize or update a duplicate-guarded skill under <piHome>/harness/skills/.",
    parameters: obj({
      slug: opt(str()),
      name: opt(str()),
      title: opt(str()),
      content: str({ minLength: 1 }),
      description: opt(str()),
      threshold: opt(num()),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeHarnessUpsertSkill(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const harnessDeleteTool = defineTool({
    name: "harness.delete",
    description: "Delete a mutable Tier-1/Tier-2 harness file (Tier-3 and SIM protected).",
    parameters: obj({
      path: str({ minLength: 1 }),
    }),
    callers: ["model", "tools"],
    execute: async (args, api, context) => {
      const res = await executeHarnessDelete(args, api, context);
      return {
        output: [{ type: "text", text: JSON.stringify(res) }],
        details: res,
      };
    },
  });

  const namespaceHandlers: FastLoopArtifacts["namespaceHandlers"] = {
    "refine.run": (args, api, context) => executeRefineRun(args, api, context),
    "refine.status": (args, api, context) => executeRefineStatus(args, api, context),
    "refine.rollback": (args, api, context) => executeRefineRollback(args, api, context),
    "harness.list": (args, api, context) => executeHarnessList(args, api, context),
    "harness.get": (args, api, context) => executeHarnessGet(args, api, context),
    "harness.upsert_prompt_note": (args, api, context) =>
      executeHarnessUpsertPromptNote(args, api, context),
    "harness.upsert_skill": (args, api, context) =>
      executeHarnessUpsertSkill(args, api, context),
    "harness.delete": (args, api, context) => executeHarnessDelete(args, api, context),
  };

  return {
    refinePlanTask,
    boundaryOverlayTask,
    tools: [
      refineRunTool,
      refineStatusTool,
      refineRollbackTool,
      harnessListTool,
      harnessGetTool,
      harnessUpsertNoteTool,
      harnessUpsertSkillTool,
      harnessDeleteTool,
    ],
    generationHook,
    namespaceHandlers,
    rollbackSnapshot,
  };
}
