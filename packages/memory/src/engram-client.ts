import {
  assertContentSafe,
  assertObservationInputsSafe,
  buildProvenance,
  isSemverAtLeast,
  parseSemverTuple,
  resolveDefaultProject,
  sha256Utf8,
  verifyUtf8BytesEqual,
} from "./safety.js";
import {
  type CurrentProjectInfo,
  type MemoryCallOptions,
  type MemoryCompatibilityResult,
  type MemoryObservation,
  type MemoryProvenance,
  type MemorySaveInput,
  type MemorySearchInput,
  type MemorySessionSummaryInput,
  type MemorySessionSummaryRecord,
  type MemoryTimelineInput,
  MemoryTransportError,
  MIN_ENGRAM_VERSION,
} from "./types.js";

const MIN_ENGRAM_TUPLE = parseSemverTuple(MIN_ENGRAM_VERSION)!;
const DEFAULT_ENGRAM_TIMEOUT_MS = 5_000;

export interface EngramClientOptions {
  readonly baseUrl: string;
  readonly project?: string;
  readonly workspaceDir?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly defaultProvenance?: Partial<MemoryProvenance>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" ? val : undefined;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readStringArray(
  obj: Record<string, unknown>,
  key: string,
): readonly string[] {
  const val = obj[key];
  if (!Array.isArray(val)) {
    return [];
  }
  return val.filter((item): item is string => typeof item === "string");
}

function normalizeProvenance(
  raw: unknown,
  fallbackProject: string,
  fallbackCreatedAt: string,
): MemoryProvenance {
  if (!isRecord(raw)) {
    return buildProvenance(fallbackProject, { createdAt: fallbackCreatedAt });
  }
  const project = readOptionalString(raw, "project") ?? fallbackProject;
  const role = readOptionalString(raw, "role");
  const model = readOptionalString(raw, "model");
  return {
    sessionId: readOptionalString(raw, "sessionId") ?? "default",
    conversationId: readOptionalString(raw, "conversationId") ?? "root",
    project,
    ...(role !== undefined ? { role } : {}),
    ...(model !== undefined ? { model } : {}),
    source: readOptionalString(raw, "source") ?? "engram",
    createdAt: readOptionalString(raw, "createdAt") ?? fallbackCreatedAt,
  };
}

function normalizeObservation(
  raw: unknown,
  fallbackProject: string,
): MemoryObservation | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = readOptionalString(raw, "id");
  const content = readOptionalString(raw, "content");
  if (id === undefined || content === undefined) {
    return null;
  }
  const project = readOptionalString(raw, "project") ?? fallbackProject;
  const createdAt =
    readOptionalString(raw, "createdAt") ?? new Date().toISOString();
  const updatedAt = readOptionalString(raw, "updatedAt") ?? createdAt;
  const title = readOptionalString(raw, "title");
  const topicKey =
    readOptionalString(raw, "topicKey") ?? readOptionalString(raw, "topic_key");
  const score = readOptionalNumber(raw, "score");
  return {
    id,
    project,
    kind: readOptionalString(raw, "kind") ?? "note",
    ...(title !== undefined ? { title } : {}),
    content,
    ...(topicKey !== undefined ? { topicKey } : {}),
    tags: readStringArray(raw, "tags"),
    provenance: normalizeProvenance(raw["provenance"], project, createdAt),
    contentSha256:
      readOptionalString(raw, "contentSha256") ?? sha256Utf8(content),
    createdAt,
    updatedAt,
    ...(score !== undefined ? { score } : {}),
  };
}

function normalizeSummaryRecord(
  raw: unknown,
  fallbackProject: string,
): MemorySessionSummaryRecord | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = readOptionalString(raw, "id");
  const summary = readOptionalString(raw, "summary");
  if (id === undefined || summary === undefined) {
    return null;
  }
  const project = readOptionalString(raw, "project") ?? fallbackProject;
  const createdAt =
    readOptionalString(raw, "createdAt") ?? new Date().toISOString();
  const reason = readOptionalString(raw, "reason");
  const provenance = normalizeProvenance(raw["provenance"], project, createdAt);
  return {
    id,
    project,
    sessionId:
      readOptionalString(raw, "sessionId") ?? provenance.sessionId,
    conversationId:
      readOptionalString(raw, "conversationId") ?? provenance.conversationId,
    summary,
    ...(reason !== undefined ? { reason } : {}),
    provenance,
    createdAt,
  };
}

function extractObservationList(
  raw: unknown,
  fallbackProject: string,
): MemoryObservation[] {
  const arr = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["items"])
      ? raw["items"]
      : isRecord(raw) && Array.isArray(raw["observations"])
        ? raw["observations"]
        : [];
  const results: MemoryObservation[] = [];
  for (const item of arr) {
    const normalized = normalizeObservation(item, fallbackProject);
    if (normalized) {
      results.push(normalized);
    }
  }
  return results;
}

export class EngramClient {
  readonly baseUrl: string;
  readonly project: string;
  readonly workspaceDir?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultProvenance?: Partial<MemoryProvenance>;

  constructor(options: EngramClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.project = resolveDefaultProject(options.project, options.workspaceDir);
    if (options.workspaceDir !== undefined) {
      this.workspaceDir = options.workspaceDir;
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ENGRAM_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (options.defaultProvenance !== undefined) {
      this.defaultProvenance = options.defaultProvenance;
    }
  }

  private async requestJson(
    pathAndQuery: string,
    init: RequestInit = {},
    externalSignal?: AbortSignal,
  ): Promise<{ readonly status: number; readonly data: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(
        new Error(`Engram request timed out after ${this.timeoutMs} ms`),
      );
    }, this.timeoutMs);

    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${pathAndQuery}`, {
        ...init,
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      let data: unknown = null;
      if (text.length > 0) {
        try {
          data = JSON.parse(text) as unknown;
        } catch {
          data = text;
        }
      }
      return { status: response.status, data };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async checkCompatibility(
    options?: MemoryCallOptions,
  ): Promise<MemoryCompatibilityResult> {
    try {
      const { status, data } = await this.requestJson(
        "/compatibility",
        { method: "GET" },
        options?.signal,
      );
      if (status < 200 || status >= 300) {
        return {
          compatible: false,
          minVersion: MIN_ENGRAM_VERSION,
          reason: `GET /compatibility returned HTTP ${status}`,
        };
      }
      if (!isRecord(data)) {
        return {
          compatible: false,
          minVersion: MIN_ENGRAM_VERSION,
          reason: "GET /compatibility returned non-JSON object response",
        };
      }
      const version =
        readOptionalString(data, "version") ??
        readOptionalString(data, "engramVersion");
      if (!version) {
        return {
          compatible: false,
          minVersion: MIN_ENGRAM_VERSION,
          reason: "GET /compatibility response missing 'version' field",
        };
      }
      const parsed = parseSemverTuple(version);
      if (!parsed) {
        return {
          compatible: false,
          version,
          minVersion: MIN_ENGRAM_VERSION,
          reason: `Unparseable Engram version '${version}'`,
        };
      }
      if (!isSemverAtLeast(parsed, MIN_ENGRAM_TUPLE)) {
        return {
          compatible: false,
          version,
          minVersion: MIN_ENGRAM_VERSION,
          reason: `Engram version ${version} is below minimum required ${MIN_ENGRAM_VERSION}`,
        };
      }
      if (data["compatible"] === false) {
        return {
          compatible: false,
          version,
          minVersion: MIN_ENGRAM_VERSION,
          reason:
            readOptionalString(data, "reason") ??
            "Engram server reported compatible=false",
        };
      }
      return {
        compatible: true,
        version,
        minVersion: MIN_ENGRAM_VERSION,
      };
    } catch (error) {
      return {
        compatible: false,
        minVersion: MIN_ENGRAM_VERSION,
        reason:
          error instanceof Error
            ? `Engram unreachable at ${this.baseUrl}: ${error.message}`
            : `Engram unreachable at ${this.baseUrl}`,
      };
    }
  }

  async mem_current_project(
    options?: MemoryCallOptions,
  ): Promise<CurrentProjectInfo> {
    const { status, data } = await this.requestJson(
      "/current_project",
      { method: "GET" },
      options?.signal,
    );
    if (status === 404) {
      return {
        project: this.project,
        ...(this.workspaceDir !== undefined
          ? { workspaceDir: this.workspaceDir }
          : {}),
      };
    }
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `GET /current_project failed with HTTP ${status}`,
        status,
      );
    }
    if (isRecord(data)) {
      const project = readOptionalString(data, "project") ?? this.project;
      const workspaceDir =
        readOptionalString(data, "workspaceDir") ?? this.workspaceDir;
      return {
        project,
        ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      };
    }
    return {
      project: this.project,
      ...(this.workspaceDir !== undefined
        ? { workspaceDir: this.workspaceDir }
        : {}),
    };
  }

  async mem_search(
    input: MemorySearchInput,
    options?: MemoryCallOptions,
  ): Promise<readonly MemoryObservation[]> {
    const project = input.project ?? this.project;
    const params = new URLSearchParams({
      q: input.query,
      limit: String(input.limit ?? 10),
      project,
    });
    const { status, data } = await this.requestJson(
      `/search?${params.toString()}`,
      { method: "GET" },
      options?.signal,
    );
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `GET /search failed with HTTP ${status}`,
        status,
      );
    }
    return extractObservationList(data, project);
  }

  async mem_timeline(
    input: MemoryTimelineInput,
    options?: MemoryCallOptions,
  ): Promise<readonly MemoryObservation[]> {
    const project = input.project ?? this.project;
    const params = new URLSearchParams({
      anchorId: input.anchorId,
      before: String(input.before ?? 3),
      after: String(input.after ?? 3),
      project,
    });
    const { status, data } = await this.requestJson(
      `/timeline?${params.toString()}`,
      { method: "GET" },
      options?.signal,
    );
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `GET /timeline failed with HTTP ${status}`,
        status,
      );
    }
    return extractObservationList(data, project);
  }

  async mem_get_observation(
    id: string,
    options?: MemoryCallOptions,
  ): Promise<MemoryObservation | null> {
    const { status, data } = await this.requestJson(
      `/observations/${encodeURIComponent(id)}`,
      { method: "GET" },
      options?.signal,
    );
    if (status === 404) {
      return null;
    }
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `GET /observations/${id} failed with HTTP ${status}`,
        status,
      );
    }
    const candidate =
      isRecord(data) && isRecord(data["observation"])
        ? data["observation"]
        : data;
    return normalizeObservation(candidate, this.project);
  }

  async mem_save(
    input: MemorySaveInput,
    options?: MemoryCallOptions,
  ): Promise<MemoryObservation> {
    assertObservationInputsSafe({
      content: input.content,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.topicKey !== undefined ? { topicKey: input.topicKey } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
    });

    const project = input.project ?? this.project;
    const provenance = buildProvenance(
      project,
      input.provenance,
      this.defaultProvenance,
    );
    const contentSha256 = sha256Utf8(input.content);

    const payload = {
      project,
      content: input.content,
      ...(input.title !== undefined ? { title: input.title } : {}),
      tags: input.tags ? [...input.tags] : [],
      kind: input.kind ?? "note",
      ...(input.topicKey !== undefined ? { topicKey: input.topicKey } : {}),
      provenance,
      contentSha256,
    };

    const { status, data } = await this.requestJson(
      "/observations",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      options?.signal,
    );
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `POST /observations failed with HTTP ${status}`,
        status,
      );
    }

    const candidate =
      isRecord(data) && isRecord(data["observation"])
        ? data["observation"]
        : data;
    const saved = normalizeObservation(candidate, project);
    if (!saved) {
      throw new MemoryTransportError(
        "POST /observations returned invalid observation payload",
        status,
      );
    }

    // Post-save read-back verification: UTF-8 byte-for-byte integrity check.
    const verifiedObs = await this.mem_get_observation(saved.id, options);
    verifyUtf8BytesEqual(saved.id, input.content, verifiedObs?.content);
    return verifiedObs ?? saved;
  }

  async mem_session_summary(
    input: MemorySessionSummaryInput,
    options?: MemoryCallOptions,
  ): Promise<MemorySessionSummaryRecord> {
    assertContentSafe(input.summary, "session summary");
    if (input.reason !== undefined && input.reason.length > 0) {
      assertContentSafe(input.reason, "session summary reason");
    }

    const project = input.project ?? this.project;
    const provenance = buildProvenance(
      project,
      {
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.conversationId !== undefined
          ? { conversationId: input.conversationId }
          : {}),
        ...input.provenance,
      },
      this.defaultProvenance,
    );

    const payload = {
      project,
      sessionId: provenance.sessionId,
      conversationId: provenance.conversationId,
      summary: input.summary,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      provenance,
    };

    const { status, data } = await this.requestJson(
      "/session_summaries",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      options?.signal,
    );
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `POST /session_summaries failed with HTTP ${status}`,
        status,
      );
    }

    const candidate =
      isRecord(data) && isRecord(data["summary"]) ? data["summary"] : data;
    const record = normalizeSummaryRecord(candidate, project);
    if (!record) {
      throw new MemoryTransportError(
        "POST /session_summaries returned invalid summary payload",
        status,
      );
    }
    return record;
  }

  async listSessionSummaries(
    limit = 10,
    project?: string,
    options?: MemoryCallOptions,
  ): Promise<readonly MemorySessionSummaryRecord[]> {
    const resolvedProject = project ?? this.project;
    const params = new URLSearchParams({
      project: resolvedProject,
      limit: String(limit),
    });
    const { status, data } = await this.requestJson(
      `/session_summaries?${params.toString()}`,
      { method: "GET" },
      options?.signal,
    );
    if (status === 404) {
      return [];
    }
    if (status < 200 || status >= 300) {
      throw new MemoryTransportError(
        `GET /session_summaries failed with HTTP ${status}`,
        status,
      );
    }
    const arr = Array.isArray(data)
      ? data
      : isRecord(data) && Array.isArray(data["items"])
        ? data["items"]
        : [];
    const results: MemorySessionSummaryRecord[] = [];
    for (const item of arr) {
      const record = normalizeSummaryRecord(item, resolvedProject);
      if (record) {
        results.push(record);
      }
    }
    return results;
  }
}
