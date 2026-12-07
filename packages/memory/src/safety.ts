import { createHash } from "node:crypto";
import path from "node:path";
import { scanContent, type ScanFinding } from "@harsi/guardrails";
import {
  type MemoryObservation,
  MemoryPostSaveVerificationError,
  type MemoryProvenance,
  MemorySafetyError,
} from "./types.js";

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

export function assertContentSafe(text: string, label = "memory content"): void {
  const result = scanContent(text);
  if (!result.clean) {
    const summary = result.findings
      .map((f) => `${f.category}: ${f.message}`)
      .join("; ");
    throw new MemorySafetyError(
      `Rejected unsafe ${label}: ${summary}`,
      result.findings,
    );
  }
}

export function assertObservationInputsSafe(options: {
  readonly content: string;
  readonly title?: string;
  readonly topicKey?: string;
  readonly tags?: readonly string[];
}): void {
  assertContentSafe(options.content, "memory content");
  if (options.title !== undefined && options.title.length > 0) {
    assertContentSafe(options.title, "memory title");
  }
  if (options.topicKey !== undefined && options.topicKey.length > 0) {
    assertContentSafe(options.topicKey, "memory topicKey");
  }
  if (options.tags) {
    for (const tag of options.tags) {
      if (tag.length > 0) {
        assertContentSafe(tag, "memory tag");
      }
    }
  }
}

/**
 * Verify that `actualContent` fetched from storage matches `expectedContent`
 * byte-for-byte in UTF-8. Throws `MemoryPostSaveVerificationError` on missing
 * observation, truncation, or mutation.
 */
export function verifyUtf8BytesEqual(
  observationId: string,
  expectedContent: string,
  actualContent: string | undefined,
): string {
  const expectedBuf = Buffer.from(expectedContent, "utf8");
  const expectedSha256 = createHash("sha256").update(expectedBuf).digest("hex");

  if (actualContent === undefined) {
    throw new MemoryPostSaveVerificationError({
      message: `Post-save verification failed for observation '${observationId}': observation not found on read-back`,
      observationId,
      expectedSha256,
      actualSha256: "",
      expectedBytes: expectedBuf.byteLength,
      actualBytes: 0,
    });
  }

  const actualBuf = Buffer.from(actualContent, "utf8");
  const actualSha256 = createHash("sha256").update(actualBuf).digest("hex");

  if (Buffer.compare(expectedBuf, actualBuf) !== 0) {
    throw new MemoryPostSaveVerificationError({
      message: `Post-save UTF-8 byte verification failed for observation '${observationId}' (expected ${expectedBuf.byteLength} bytes sha256=${expectedSha256.slice(0, 12)}, got ${actualBuf.byteLength} bytes sha256=${actualSha256.slice(0, 12)})`,
      observationId,
      expectedSha256,
      actualSha256,
      expectedBytes: expectedBuf.byteLength,
      actualBytes: actualBuf.byteLength,
    });
  }

  return expectedSha256;
}

export function resolveDefaultProject(
  project?: string,
  workspaceDir?: string,
): string {
  if (project && project.trim().length > 0) {
    return project.trim();
  }
  if (workspaceDir && workspaceDir.trim().length > 0) {
    const base = path.basename(path.resolve(workspaceDir));
    if (base.length > 0) {
      return base;
    }
  }
  return "default";
}

export function buildProvenance(
  project: string,
  partial?: Partial<MemoryProvenance>,
  defaults?: Partial<MemoryProvenance>,
): MemoryProvenance {
  return {
    sessionId: partial?.sessionId ?? defaults?.sessionId ?? "default",
    conversationId:
      partial?.conversationId ?? defaults?.conversationId ?? "root",
    project: partial?.project ?? project,
    ...((partial?.role ?? defaults?.role) !== undefined
      ? { role: partial?.role ?? defaults?.role }
      : {}),
    ...((partial?.model ?? defaults?.model) !== undefined
      ? { model: partial?.model ?? defaults?.model }
      : {}),
    source: partial?.source ?? defaults?.source ?? "harsi",
    createdAt:
      partial?.createdAt ?? defaults?.createdAt ?? new Date().toISOString(),
  };
}

export function parseSemverTuple(
  raw: string,
): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw.trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSemverAtLeast(
  actual: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean {
  if (actual[0] !== min[0]) return actual[0] > min[0];
  if (actual[1] !== min[1]) return actual[1] > min[1];
  return actual[2] >= min[2];
}

const BREAKOUT_TAG_RE =
  /<(\/?(?:memory-context|standing-instructions|system|role|harness-notes|active-goal|instructions|core-prompt|prompt|engram-recall|tool_result|user_input|developer)\b[^>]*)>/gi;

const UNICODE_TAG_STRIP_RE = /[\u{E0000}-\u{E007F}]+/gu;
const BIDI_OVERRIDE_STRIP_RE = /[\u202A-\u202E\u2066-\u2069]+/g;

function redactFindingSpans(
  input: string,
  findings: readonly ScanFinding[],
): string {
  const redactable = findings
    .filter(
      (f) =>
        f.category === "pem_key" ||
        f.category === "provider_token" ||
        f.category === "high_entropy_secret" ||
        f.category === "prompt_injection",
    )
    .sort((a, b) => a.offset - b.offset);

  if (redactable.length === 0) {
    return input;
  }

  let cursor = 0;
  const parts: string[] = [];
  for (const finding of redactable) {
    if (finding.offset < cursor) {
      continue;
    }
    parts.push(input.slice(cursor, finding.offset));
    parts.push(`[REDACTED:${finding.category}]`);
    cursor = finding.offset + finding.length;
  }
  parts.push(input.slice(cursor));
  return parts.join("");
}

/**
 * Sanitize recalled memory text before embedding inside `<memory-context>`:
 * strips hidden Unicode tag/bidi characters, redacts any secret/injection spans
 * reported by `scanContent()`, and escapes XML prompt-delimiter breakout tags.
 */
export function sanitizeRecalledText(text: string): string {
  let sanitized = text
    .replace(UNICODE_TAG_STRIP_RE, "")
    .replace(BIDI_OVERRIDE_STRIP_RE, "");

  const scan = scanContent(sanitized);
  if (!scan.clean) {
    sanitized = redactFindingSpans(sanitized, scan.findings);
  }

  sanitized = sanitized.replace(BREAKOUT_TAG_RE, "&lt;$1&gt;");
  // Also escape any partial or malformed </memory-context closing sequence.
  sanitized = sanitized.replace(/<\/memory-context/gi, "&lt;/memory-context");
  sanitized = sanitized.replace(/<memory-context/gi, "&lt;memory-context");
  return sanitized;
}

/**
 * Safely wrap recalled observations inside `<memory-context>...</memory-context>`,
 * escaping embedded breakout sequences and filtering/redacting unsafe content.
 */
export function formatMemoryContext(
  observations: readonly MemoryObservation[],
  options?: { readonly maxItems?: number },
): string {
  const maxItems = options?.maxItems ?? observations.length;
  const selected = observations.slice(0, Math.max(0, maxItems));
  if (selected.length === 0) {
    return "<memory-context>\n</memory-context>";
  }

  const lines: string[] = ["<memory-context>"];
  for (const obs of selected) {
    const safeId = sanitizeRecalledText(obs.id);
    const safeKind = sanitizeRecalledText(obs.kind);
    const safeTopic = obs.topicKey
      ? ` topic=${sanitizeRecalledText(obs.topicKey)}`
      : "";
    const safeTitle = obs.title
      ? ` title="${sanitizeRecalledText(obs.title).replace(/"/g, "'")}"`
      : "";
    const safeTags =
      obs.tags.length > 0
        ? ` tags=[${obs.tags.map((t) => sanitizeRecalledText(t)).join(", ")}]`
        : "";
    const safeBody = sanitizeRecalledText(obs.content);
    lines.push(
      `- [${safeId}] (${safeKind}${safeTopic}${safeTitle}${safeTags}) ${safeBody}`,
    );
  }
  lines.push("</memory-context>");
  return lines.join("\n");
}
