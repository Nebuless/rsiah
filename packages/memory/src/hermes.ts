import { contentText, type Message } from "@harsi/core";
import { sanitizeRecalledText } from "./safety.js";
import type {
  MemoryCallOptions,
  MemoryProvenance,
  MemorySessionSummaryInput,
  MemorySessionSummaryRecord,
} from "./types.js";

export const DEFAULT_REVIEW_TURN_THRESHOLD = 10 as const;
export const DEFAULT_REVIEW_TOOL_CALL_THRESHOLD = 15 as const;
export const DEFAULT_PRECOMPACT_FLUSH_TIMEOUT_MS = 60_000 as const;

export type CorrectionCategory =
  | "prohibition"
  | "preference"
  | "replacement"
  | "directive"
  | "correction";

export interface InlineCorrectionResult {
  readonly detected: boolean;
  readonly confidence: number;
  readonly category?: CorrectionCategory;
  readonly normalizedRule?: string;
  readonly matchedPattern?: string;
}

const INTERROGATIVE_PREFIX_RE =
  /^(?:what|why|how|when|where|who|which|is|are|was|were|can|could|would|should|do|does|did|will|have|has)\b/i;

const LOG_OR_TRACE_PREFIX_RE =
  /^(?:Error:|TypeError:|ReferenceError:|SyntaxError:|Traceback \(most recent call last\):|\s+at\s+\S+)/;

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").trim();
}

function normalizeRuleText(raw: string): string {
  return raw
    .replace(/[`*_]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface CorrectionRulePattern {
  readonly name: string;
  readonly category: CorrectionCategory;
  readonly confidence: number;
  readonly regex: RegExp;
  readonly extractRule: (match: RegExpExecArray) => string;
}

const CORRECTION_PATTERNS: readonly CorrectionRulePattern[] = [
  {
    name: "leading_correction_marker",
    category: "correction",
    confidence: 0.92,
    regex:
      /^(?:actually|no|nope|wrong|that'?s\s+wrong|incorrect|wait)\s*[,:-]\s*(.+)$/i,
    extractRule: (m) => m[1] ?? m[0],
  },
  {
    name: "unpunctuated_actually_directive",
    category: "correction",
    confidence: 0.85,
    regex:
      /^actually\s+((?:use|don'?t|do\s+not|never|always|prefer|stop|keep|avoid|we|you)\b.+)$/i,
    extractRule: (m) => m[1] ?? m[0],
  },
  {
    name: "temporal_directive",
    category: "directive",
    confidence: 0.88,
    regex:
      /^(?:from\s+now\s+on|going\s+forward|for\s+future\s+reference|remember(?:\s+to|\s*:))\s*[,:-]?\s*(.+)$/i,
    extractRule: (m) => m[1] ?? m[0],
  },
  {
    name: "explicit_replacement",
    category: "replacement",
    confidence: 0.88,
    regex:
      /\b(instead\s+of\s+[^,.\n]+,\s*(?:use|prefer|run|choose)\s+[^.\n]+|(?:use|prefer|run|choose)\s+[^.\n]+\s+instead\s+of\s+[^.\n]+)/i,
    extractRule: (m) => m[1] ?? m[0],
  },
  {
    name: "explicit_prohibition",
    category: "prohibition",
    confidence: 0.85,
    regex:
      /\b((?:never|do\s+not|don'?t|stop)\s+(?:use|call|run|write|commit|edit|import|modify|push|delete|install)\b[^.!?\n]*)/i,
    extractRule: (m) => m[1] ?? m[0],
  },
  {
    name: "explicit_always_directive",
    category: "directive",
    confidence: 0.82,
    regex:
      /\b((?:always)\s+(?:use|run|check|keep|prefer|write|include|verify|validate|test)\b[^.!?\n]*)/i,
    extractRule: (m) => m[1] ?? m[0],
  },
  {
    name: "explicit_preference",
    category: "preference",
    confidence: 0.82,
    regex:
      /\b((?:(?:i|we)\s+)?prefer\s+[^.\n]+?\s+(?:over|rather\s+than)\s+[^.\n]+)/i,
    extractRule: (m) => m[1] ?? m[0],
  },
];

/**
 * Detect explicit user corrections, prohibitions, replacements, or durable
 * preferences in conversational user turns while avoiding false positives on
 * questions, code snippets, and log/error pastes.
 */
export function detectInlineCorrection(
  userText: string,
): InlineCorrectionResult {
  const withoutCodeBlocks = stripFencedCodeBlocks(userText);
  const collapsed = withoutCodeBlocks.replace(/\s+/g, " ").trim();
  if (collapsed.length < 6) {
    return { detected: false, confidence: 0 };
  }

  if (LOG_OR_TRACE_PREFIX_RE.test(withoutCodeBlocks.trim())) {
    return { detected: false, confidence: 0 };
  }

  // Pure questions (e.g. "What does 'never use' mean?") should not trigger.
  if (
    collapsed.endsWith("?") &&
    INTERROGATIVE_PREFIX_RE.test(collapsed) &&
    !/^(?:actually|no|wrong|never|always)\b/i.test(collapsed)
  ) {
    return { detected: false, confidence: 0 };
  }

  for (const pattern of CORRECTION_PATTERNS) {
    const match = pattern.regex.exec(collapsed);
    if (!match) {
      continue;
    }
    const extracted = normalizeRuleText(pattern.extractRule(match));
    if (extracted.length < 4) {
      continue;
    }
    return {
      detected: true,
      confidence: pattern.confidence,
      category: pattern.category,
      normalizedRule: extracted,
      matchedPattern: pattern.name,
    };
  }

  return { detected: false, confidence: 0 };
}

export interface PeriodicReviewState {
  readonly conversationId: string;
  readonly turnsSinceReview: number;
  readonly toolCallsSinceReview: number;
  readonly totalTurns: number;
  readonly totalToolCalls: number;
  readonly reviewCount: number;
}

export type PeriodicReviewTriggerReason =
  | "turns_threshold"
  | "tool_calls_threshold";

export interface PeriodicReviewEvent {
  readonly triggered: true;
  readonly conversationId: string;
  readonly reason: PeriodicReviewTriggerReason;
  readonly turnsSinceReview: number;
  readonly toolCallsSinceReview: number;
  readonly reviewNumber: number;
}

export interface PeriodicReviewStatus {
  readonly state: PeriodicReviewState;
  readonly reviewEvent: PeriodicReviewEvent | null;
}

export interface PeriodicReviewTrackerOptions {
  readonly turnThreshold?: number;
  readonly toolCallThreshold?: number;
}

interface MutableReviewCounters {
  turnsSinceReview: number;
  toolCallsSinceReview: number;
  totalTurns: number;
  totalToolCalls: number;
  reviewCount: number;
}

export class PeriodicReviewTracker {
  readonly turnThreshold: number;
  readonly toolCallThreshold: number;
  private readonly counters = new Map<string, MutableReviewCounters>();

  constructor(options: PeriodicReviewTrackerOptions = {}) {
    this.turnThreshold = Math.max(
      1,
      options.turnThreshold ?? DEFAULT_REVIEW_TURN_THRESHOLD,
    );
    this.toolCallThreshold = Math.max(
      1,
      options.toolCallThreshold ?? DEFAULT_REVIEW_TOOL_CALL_THRESHOLD,
    );
  }

  private ensureCounters(conversationId: string): MutableReviewCounters {
    let entry = this.counters.get(conversationId);
    if (!entry) {
      entry = {
        turnsSinceReview: 0,
        toolCallsSinceReview: 0,
        totalTurns: 0,
        totalToolCalls: 0,
        reviewCount: 0,
      };
      this.counters.set(conversationId, entry);
    }
    return entry;
  }

  private snapshotState(
    conversationId: string,
    c: MutableReviewCounters,
  ): PeriodicReviewState {
    return {
      conversationId,
      turnsSinceReview: c.turnsSinceReview,
      toolCallsSinceReview: c.toolCallsSinceReview,
      totalTurns: c.totalTurns,
      totalToolCalls: c.totalToolCalls,
      reviewCount: c.reviewCount,
    };
  }

  private evaluateThreshold(
    conversationId: string,
    c: MutableReviewCounters,
  ): PeriodicReviewEvent | null {
    let reason: PeriodicReviewTriggerReason | null = null;
    if (c.turnsSinceReview >= this.turnThreshold) {
      reason = "turns_threshold";
    } else if (c.toolCallsSinceReview >= this.toolCallThreshold) {
      reason = "tool_calls_threshold";
    }
    if (reason === null) {
      return null;
    }

    const event: PeriodicReviewEvent = {
      triggered: true,
      conversationId,
      reason,
      turnsSinceReview: c.turnsSinceReview,
      toolCallsSinceReview: c.toolCallsSinceReview,
      reviewNumber: c.reviewCount + 1,
    };
    c.reviewCount += 1;
    c.turnsSinceReview = 0;
    c.toolCallsSinceReview = 0;
    return event;
  }

  recordTurn(conversationId: string, count = 1): PeriodicReviewStatus {
    const c = this.ensureCounters(conversationId);
    const delta = Math.max(0, Math.floor(count));
    c.turnsSinceReview += delta;
    c.totalTurns += delta;
    const reviewEvent = this.evaluateThreshold(conversationId, c);
    return {
      state: this.snapshotState(conversationId, c),
      reviewEvent,
    };
  }

  recordToolCalls(conversationId: string, count = 1): PeriodicReviewStatus {
    const c = this.ensureCounters(conversationId);
    const delta = Math.max(0, Math.floor(count));
    c.toolCallsSinceReview += delta;
    c.totalToolCalls += delta;
    const reviewEvent = this.evaluateThreshold(conversationId, c);
    return {
      state: this.snapshotState(conversationId, c),
      reviewEvent,
    };
  }

  getState(conversationId: string): PeriodicReviewState {
    const c = this.ensureCounters(conversationId);
    return this.snapshotState(conversationId, c);
  }

  reset(conversationId: string): void {
    const c = this.ensureCounters(conversationId);
    c.turnsSinceReview = 0;
    c.toolCallsSinceReview = 0;
  }
}

export interface SessionSummaryCapableStore {
  saveSessionSummary(
    input: MemorySessionSummaryInput,
    options?: MemoryCallOptions,
  ): Promise<MemorySessionSummaryRecord>;
}

export interface FlushBeforeCompactOptions {
  readonly store: SessionSummaryCapableStore;
  readonly conversationId: string;
  readonly sessionId?: string;
  readonly project?: string;
  readonly messages: readonly Message[];
  readonly reason?: string;
  readonly instructions?: string;
  readonly timeoutMs?: number;
  readonly provenance?: Partial<MemoryProvenance>;
}

export interface FlushBeforeCompactResult {
  readonly flushed: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly record?: MemorySessionSummaryRecord;
  readonly error?: string;
}

export function buildCompactSummaryText(options: {
  readonly messages: readonly Message[];
  readonly reason?: string;
  readonly instructions?: string;
  readonly maxChars?: number;
}): string {
  const maxChars = options.maxChars ?? 1_500;
  const lines: string[] = [];
  if (options.reason) {
    lines.push(`Compaction reason: ${sanitizeRecalledText(options.reason)}`);
  }
  if (options.instructions) {
    lines.push(
      `Compaction instructions: ${sanitizeRecalledText(options.instructions)}`,
    );
  }

  const snippets: string[] = [];
  for (const msg of options.messages) {
    const text = contentText(msg.content).replace(/\s+/g, " ").trim();
    if (text.length === 0) {
      continue;
    }
    const safe = sanitizeRecalledText(text).slice(0, 220);
    snippets.push(`[${msg.role}] ${safe}`);
  }

  if (snippets.length === 0) {
    lines.push("Session compaction checkpoint (no text messages).");
  } else {
    const tail = snippets.slice(-8);
    lines.push(`Captured ${options.messages.length} messages before compaction:`);
    lines.push(...tail);
  }

  const joined = lines.join("\n");
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 3)}...`;
}

/**
 * Flush `mem_session_summary` before Pi Durable compaction proceeds, bounded by
 * a strict `60,000 ms` (configurable) timeout cap so hung memory backends never
 * wedge compaction.
 */
export async function flushBeforeCompact(
  options: FlushBeforeCompactOptions,
): Promise<FlushBeforeCompactResult> {
  const timeoutMs = Math.max(
    1,
    options.timeoutMs ?? DEFAULT_PRECOMPACT_FLUSH_TIMEOUT_MS,
  );
  const startedAt = Date.now();
  const controller = new AbortController();
  const summaryText = buildCompactSummaryText({
    messages: options.messages,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    ...(options.instructions !== undefined
      ? { instructions: options.instructions }
      : {}),
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(
        `Pre-compaction memory flush timed out after ${timeoutMs} ms`,
      );
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });

  try {
    const record = await Promise.race([
      options.store.saveSessionSummary(
        {
          summary: summaryText,
          ...(options.project !== undefined ? { project: options.project } : {}),
          sessionId: options.sessionId ?? options.conversationId,
          conversationId: options.conversationId,
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
          provenance: {
            source: "hermes.precompact_flush",
            conversationId: options.conversationId,
            sessionId: options.sessionId ?? options.conversationId,
            ...options.provenance,
          },
        },
        { signal: controller.signal },
      ),
      timeoutPromise,
    ]);
    return {
      flushed: true,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      record,
    };
  } catch (error) {
    return {
      flushed: false,
      timedOut,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
