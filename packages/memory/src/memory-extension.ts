import {
  arr,
  CompactionTask,
  contentText,
  defineExtension,
  defineTool,
  type Extension,
  GenerationTask,
  hook,
  int,
  type JsonValue,
  obj,
  opt,
  str,
  ToolTask,
  UserEntry,
} from "@harsi/core";
import {
  DEFAULT_PRECOMPACT_FLUSH_TIMEOUT_MS,
  detectInlineCorrection,
  flushBeforeCompact,
  type FlushBeforeCompactResult,
  type InlineCorrectionResult,
  type PeriodicReviewEvent,
  PeriodicReviewTracker,
} from "./hermes.js";
import type { MemoryStore } from "./memory-store.js";
import { formatMemoryContext } from "./safety.js";
import {
  type MemoryObservation,
  MemorySafetyError,
  type MemorySessionSummaryRecord,
} from "./types.js";

export interface CapturedInlineCorrection {
  readonly conversationId: string;
  readonly entryId: string;
  readonly correction: InlineCorrectionResult;
  readonly savedObservation?: MemoryObservation;
  readonly rejectedReason?: string;
}

export interface MemoryExtensionHermesOptions {
  readonly turnThreshold?: number;
  readonly toolCallThreshold?: number;
  readonly flushTimeoutMs?: number;
  readonly enableInlineCorrections?: boolean;
  readonly onInlineCorrection?: (
    event: CapturedInlineCorrection,
  ) => void | Promise<void>;
  readonly onPeriodicReview?: (
    event: PeriodicReviewEvent,
  ) => void | Promise<void>;
  readonly onBeforeCompactFlush?: (
    result: FlushBeforeCompactResult,
  ) => void | Promise<void>;
}

export interface MemoryExtensionOptions {
  readonly store: MemoryStore;
  readonly defaultRole?: string;
  readonly defaultModel?: string;
  readonly hermes?: MemoryExtensionHermesOptions;
}

export interface MemoryExtensionController {
  readonly extension: Extension;
  readonly store: MemoryStore;
  readonly reviewTracker: PeriodicReviewTracker;
  readonly tools: {
    readonly currentProject: ReturnType<typeof defineTool>;
    readonly search: ReturnType<typeof defineTool>;
    readonly timeline: ReturnType<typeof defineTool>;
    readonly get: ReturnType<typeof defineTool>;
    readonly save: ReturnType<typeof defineTool>;
    readonly summary: ReturnType<typeof defineTool>;
  };
  getCapturedCorrections(): readonly CapturedInlineCorrection[];
  getReviewEvents(): readonly PeriodicReviewEvent[];
  getFlushHistory(): readonly FlushBeforeCompactResult[];
}

function slugifyCorrectionRule(rule: string): string {
  const slug = rule
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug.length > 0 ? slug : "rule";
}

function provenanceToJson(
  p: MemoryObservation["provenance"],
): Record<string, JsonValue> {
  return {
    sessionId: p.sessionId,
    conversationId: p.conversationId,
    project: p.project,
    ...(p.role !== undefined ? { role: p.role } : {}),
    ...(p.model !== undefined ? { model: p.model } : {}),
    source: p.source,
    createdAt: p.createdAt,
  };
}

function observationToJson(obs: MemoryObservation): Record<string, JsonValue> {
  return {
    id: obs.id,
    project: obs.project,
    kind: obs.kind,
    ...(obs.title !== undefined ? { title: obs.title } : {}),
    content: obs.content,
    ...(obs.topicKey !== undefined ? { topicKey: obs.topicKey } : {}),
    tags: [...obs.tags],
    provenance: provenanceToJson(obs.provenance),
    contentSha256: obs.contentSha256,
    createdAt: obs.createdAt,
    updatedAt: obs.updatedAt,
    ...(obs.score !== undefined ? { score: obs.score } : {}),
  };
}

function summaryToJson(
  rec: MemorySessionSummaryRecord,
): Record<string, JsonValue> {
  return {
    id: rec.id,
    project: rec.project,
    sessionId: rec.sessionId,
    conversationId: rec.conversationId,
    summary: rec.summary,
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
    provenance: provenanceToJson(rec.provenance),
    createdAt: rec.createdAt,
  };
}

export function createMemoryExtension(
  options: MemoryExtensionOptions,
): MemoryExtensionController {
  const { store } = options;
  const hermesOpts = options.hermes ?? {};
  const enableInlineCorrections = hermesOpts.enableInlineCorrections ?? true;
  const flushTimeoutMs =
    hermesOpts.flushTimeoutMs ?? DEFAULT_PRECOMPACT_FLUSH_TIMEOUT_MS;

  const reviewTracker = new PeriodicReviewTracker({
    ...(hermesOpts.turnThreshold !== undefined
      ? { turnThreshold: hermesOpts.turnThreshold }
      : {}),
    ...(hermesOpts.toolCallThreshold !== undefined
      ? { toolCallThreshold: hermesOpts.toolCallThreshold }
      : {}),
  });

  const seenUserEntryIds = new Set<string>();
  const capturedCorrections: CapturedInlineCorrection[] = [];
  const reviewEvents: PeriodicReviewEvent[] = [];
  const flushHistory: FlushBeforeCompactResult[] = [];

  const emitPeriodicReview = async (
    event: PeriodicReviewEvent | null,
  ): Promise<void> => {
    if (!event) {
      return;
    }
    reviewEvents.push(event);
    await hermesOpts.onPeriodicReview?.(event);
  };

  const currentProjectTool = defineTool({
    name: "mem.current_project",
    description: "Return the active project identifier and memory backend status.",
    parameters: obj({}),
    callers: ["tools"],
    execute: async () => {
      const info = await store.currentProject();
      const payload = {
        project: info.project,
        ...(info.workspaceDir !== undefined
          ? { workspaceDir: info.workspaceDir }
          : {}),
        activeBackend: store.activeBackend,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  const searchTool = defineTool({
    name: "mem.search",
    description: "Search persistent memory observations for the active project.",
    parameters: obj({
      query: str({ minLength: 1 }),
      limit: opt(int({ minimum: 1, maximum: 100 })),
      project: opt(str()),
    }),
    callers: ["tools"],
    execute: async (args) => {
      const items = await store.search({
        query: args.query,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.project !== undefined ? { project: args.project } : {}),
      });
      const payload: Record<string, JsonValue> = {
        items: items.map(observationToJson),
        count: items.length,
        formattedContext: formatMemoryContext(items),
        activeBackend: store.activeBackend,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  const timelineTool = defineTool({
    name: "mem.timeline",
    description: "Fetch chronological context around a memory observation ID.",
    parameters: obj({
      anchorId: str({ minLength: 1 }),
      before: opt(int({ minimum: 0, maximum: 50 })),
      after: opt(int({ minimum: 0, maximum: 50 })),
      project: opt(str()),
    }),
    callers: ["tools"],
    execute: async (args) => {
      const items = await store.timeline({
        anchorId: args.anchorId,
        ...(args.before !== undefined ? { before: args.before } : {}),
        ...(args.after !== undefined ? { after: args.after } : {}),
        ...(args.project !== undefined ? { project: args.project } : {}),
      });
      const payload: Record<string, JsonValue> = {
        items: items.map(observationToJson),
        count: items.length,
        formattedContext: formatMemoryContext(items),
        activeBackend: store.activeBackend,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  const getTool = defineTool({
    name: "mem.get",
    description: "Retrieve exact full observations by their IDs.",
    parameters: obj({
      ids: arr(str({ minLength: 1 })),
    }),
    callers: ["tools"],
    execute: async (args) => {
      const items = await store.getObservations(args.ids);
      const payload: Record<string, JsonValue> = {
        items: items.map(observationToJson),
        count: items.length,
        formattedContext: formatMemoryContext(items),
        activeBackend: store.activeBackend,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  const saveTool = defineTool({
    name: "mem.save",
    description:
      "Save or topicKey-upsert a scanned memory observation with provenance and UTF-8 byte verification.",
    parameters: obj({
      content: str({ minLength: 1 }),
      title: opt(str()),
      tags: opt(arr(str())),
      kind: opt(str()),
      topicKey: opt(str()),
      project: opt(str()),
    }),
    callers: ["tools"],
    execute: async (args, api) => {
      const convId = String(api.conversationId);
      const obs = await store.save({
        content: args.content,
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(args.topicKey !== undefined ? { topicKey: args.topicKey } : {}),
        ...(args.project !== undefined ? { project: args.project } : {}),
        provenance: {
          sessionId: convId,
          conversationId: convId,
          ...(options.defaultRole !== undefined
            ? { role: options.defaultRole }
            : {}),
          ...(options.defaultModel !== undefined
            ? { model: options.defaultModel }
            : {}),
          source: "mem.save",
        },
      });
      const payload: Record<string, JsonValue> = {
        saved: true,
        id: obs.id,
        project: obs.project,
        kind: obs.kind,
        ...(obs.topicKey !== undefined ? { topicKey: obs.topicKey } : {}),
        contentSha256: obs.contentSha256,
        observation: observationToJson(obs),
        activeBackend: store.activeBackend,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  const summaryTool = defineTool({
    name: "mem.summary",
    description:
      "List recent session summaries or save a structured session summary.",
    parameters: obj({
      limit: opt(int({ minimum: 1, maximum: 100 })),
      summary: opt(str({ minLength: 1 })),
      reason: opt(str()),
      project: opt(str()),
    }),
    callers: ["tools"],
    execute: async (args, api) => {
      const convId = String(api.conversationId);
      if (args.summary !== undefined) {
        const record: MemorySessionSummaryRecord =
          await store.saveSessionSummary({
            summary: args.summary,
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
            ...(args.project !== undefined ? { project: args.project } : {}),
            sessionId: convId,
            conversationId: convId,
            provenance: {
              ...(options.defaultRole !== undefined
                ? { role: options.defaultRole }
                : {}),
              ...(options.defaultModel !== undefined
                ? { model: options.defaultModel }
                : {}),
              source: "mem.summary",
            },
          });
        const jsonRecord = summaryToJson(record);
        const payload: Record<string, JsonValue> = {
          ok: true,
          saved: true,
          record: jsonRecord,
          items: [jsonRecord],
          count: 1,
          activeBackend: store.activeBackend,
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      }

      const items = await store.listSessionSummaries(
        args.limit ?? 5,
        args.project,
      );
      const payload: Record<string, JsonValue> = {
        ok: true,
        items: items.map(summaryToJson),
        count: items.length,
        activeBackend: store.activeBackend,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  const generationHook = hook(GenerationTask, {
    beforeRequest: async (_request, api, context) => {
      const convKey = String(api.conversationId);
      const page = await api.entries(
        { order: "descending" },
        20,
        undefined,
        context,
      );
      const unseenUserEntries = page.items
        .filter(
          (entry) =>
            UserEntry.is(entry) && !seenUserEntryIds.has(String(entry.id)),
        )
        .reverse();

      for (const entry of unseenUserEntries) {
        const entryId = String(entry.id);
        seenUserEntryIds.add(entryId);

        const turnStatus = reviewTracker.recordTurn(convKey);
        await emitPeriodicReview(turnStatus.reviewEvent);

        if (!enableInlineCorrections || !entry.model) {
          continue;
        }

        const userText = entry.model
          .map((msg) => contentText(msg.content))
          .join("\n")
          .trim();
        if (userText.length === 0) {
          continue;
        }

        const correction = detectInlineCorrection(userText);
        if (!correction.detected) {
          continue;
        }

        const ruleContent = correction.normalizedRule ?? userText;
        const topicKey = `correction:${slugifyCorrectionRule(ruleContent)}`;
        let captured: CapturedInlineCorrection;
        try {
          const savedObservation = await store.save({
            kind: "correction",
            title: `Inline correction (${correction.category ?? "correction"})`,
            content: ruleContent,
            topicKey,
            tags: [
              "hermes",
              "inline-correction",
              correction.category ?? "correction",
            ],
            provenance: {
              sessionId: convKey,
              conversationId: convKey,
              ...(options.defaultRole !== undefined
                ? { role: options.defaultRole }
                : {}),
              ...(options.defaultModel !== undefined
                ? { model: options.defaultModel }
                : {}),
              source: "hermes.inline_correction",
            },
          });
          captured = {
            conversationId: convKey,
            entryId,
            correction,
            savedObservation,
          };
        } catch (error) {
          captured = {
            conversationId: convKey,
            entryId,
            correction,
            rejectedReason:
              error instanceof MemorySafetyError
                ? error.message
                : error instanceof Error
                  ? error.message
                  : String(error),
          };
        }

        capturedCorrections.push(captured);
        await hermesOpts.onInlineCorrection?.(captured);
      }

      return undefined;
    },
  });

  const toolHook = hook(ToolTask, {
    afterTool: async (call, _result, api) => {
      if (call.parent) {
        // Count model-issued top-level tool calls so nested api.executeTool
        // calls inside repl_exec do not double-count.
        return undefined;
      }
      const status = reviewTracker.recordToolCalls(String(api.conversationId), 1);
      await emitPeriodicReview(status.reviewEvent);
      return undefined;
    },
  });

  const compactionHook = hook(CompactionTask, {
    beforeCompact: async (compaction, api) => {
      const convId = String(api.conversationId);
      const flushResult = await flushBeforeCompact({
        store,
        conversationId: convId,
        sessionId: convId,
        project: store.project,
        messages: compaction.messages,
        reason: compaction.reason,
        ...(compaction.instructions !== undefined
          ? { instructions: compaction.instructions }
          : {}),
        timeoutMs: flushTimeoutMs,
        provenance: {
          ...(options.defaultRole !== undefined
            ? { role: options.defaultRole }
            : {}),
          ...(options.defaultModel !== undefined
            ? { model: options.defaultModel }
            : {}),
        },
      });
      flushHistory.push(flushResult);
      await hermesOpts.onBeforeCompactFlush?.(flushResult);
      return undefined;
    },
  });

  const extension = defineExtension({
    name: "memory",
    tools: [
      currentProjectTool,
      searchTool,
      timelineTool,
      getTool,
      saveTool,
      summaryTool,
    ],
    hooks: [generationHook, toolHook, compactionHook],
  });

  return {
    extension,
    store,
    reviewTracker,
    tools: {
      currentProject: currentProjectTool,
      search: searchTool,
      timeline: timelineTool,
      get: getTool,
      save: saveTool,
      summary: summaryTool,
    },
    getCapturedCorrections: () => [...capturedCorrections],
    getReviewEvents: () => [...reviewEvents],
    getFlushHistory: () => [...flushHistory],
  };
}
