import type { ScanFinding } from "@harsi/guardrails";

export const MIN_ENGRAM_VERSION = "3.7.2" as const;

export type MemoryBackendKind = "engram" | "fts5_fallback";

export interface MemoryProvenance {
  readonly sessionId: string;
  readonly conversationId: string;
  readonly project: string;
  readonly role?: string;
  readonly model?: string;
  readonly source: string;
  readonly createdAt: string;
}

export interface MemoryObservation {
  readonly id: string;
  readonly project: string;
  readonly kind: string;
  readonly title?: string;
  readonly content: string;
  readonly topicKey?: string;
  readonly tags: readonly string[];
  readonly provenance: MemoryProvenance;
  readonly contentSha256: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly score?: number;
}

export interface MemorySaveInput {
  readonly content: string;
  readonly title?: string;
  readonly tags?: readonly string[];
  readonly kind?: string;
  readonly topicKey?: string;
  readonly project?: string;
  readonly provenance?: Partial<MemoryProvenance>;
}

export interface MemorySearchInput {
  readonly query: string;
  readonly limit?: number;
  readonly project?: string;
}

export interface MemoryTimelineInput {
  readonly anchorId: string;
  readonly before?: number;
  readonly after?: number;
  readonly project?: string;
}

export interface MemorySessionSummaryInput {
  readonly summary: string;
  readonly project?: string;
  readonly sessionId?: string;
  readonly conversationId?: string;
  readonly reason?: string;
  readonly provenance?: Partial<MemoryProvenance>;
}

export interface MemorySessionSummaryRecord {
  readonly id: string;
  readonly project: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly summary: string;
  readonly reason?: string;
  readonly provenance: MemoryProvenance;
  readonly createdAt: string;
}

export interface MemoryCompatibilityResult {
  readonly compatible: boolean;
  readonly version?: string;
  readonly minVersion: string;
  readonly reason?: string;
}

export interface CurrentProjectInfo {
  readonly project: string;
  readonly workspaceDir?: string;
}

export interface MemoryCallOptions {
  readonly signal?: AbortSignal;
}

export interface CogneeOutboxEntry {
  readonly id: number;
  readonly observationId: string;
  readonly project: string;
  readonly topicKey: string | null;
  readonly payloadJson: string;
  readonly status: string;
  readonly createdAt: string;
}

export class MemorySafetyError extends Error {
  readonly findings: readonly ScanFinding[];

  constructor(message: string, findings: readonly ScanFinding[]) {
    super(message);
    this.name = "MemorySafetyError";
    this.findings = findings;
  }
}

export class MemoryPostSaveVerificationError extends Error {
  readonly observationId: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly expectedBytes: number;
  readonly actualBytes: number;

  constructor(options: {
    readonly message: string;
    readonly observationId: string;
    readonly expectedSha256: string;
    readonly actualSha256: string;
    readonly expectedBytes: number;
    readonly actualBytes: number;
  }) {
    super(options.message);
    this.name = "MemoryPostSaveVerificationError";
    this.observationId = options.observationId;
    this.expectedSha256 = options.expectedSha256;
    this.actualSha256 = options.actualSha256;
    this.expectedBytes = options.expectedBytes;
    this.actualBytes = options.actualBytes;
  }
}

export class MemoryTransportError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "MemoryTransportError";
    if (status !== undefined) {
      this.status = status;
    }
  }
}
