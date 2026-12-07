import path from "node:path";
import { EngramClient } from "./engram-client.js";
import { Fts5MemoryStore } from "./fts5-store.js";
import { formatMemoryContext, resolveDefaultProject } from "./safety.js";
import {
  type CogneeOutboxEntry,
  type CurrentProjectInfo,
  type MemoryBackendKind,
  type MemoryCallOptions,
  type MemoryObservation,
  type MemoryProvenance,
  type MemorySaveInput,
  type MemorySearchInput,
  type MemorySessionSummaryInput,
  type MemorySessionSummaryRecord,
  type MemoryTimelineInput,
  MIN_ENGRAM_VERSION,
} from "./types.js";

export interface MemoryStoreOptions {
  readonly dbPath?: string;
  readonly piHome?: string;
  readonly engramUrl?: string;
  readonly project?: string;
  readonly workspaceDir?: string;
  readonly engramTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly defaultProvenance?: Partial<MemoryProvenance>;
}

export interface MemoryStoreDiagnostics {
  readonly activeBackend: MemoryBackendKind;
  readonly project: string;
  readonly dbPath: string;
  readonly engramUrl?: string;
  readonly engramVersion?: string;
  readonly minEngramVersion: string;
  readonly fallbackReason?: string;
}

export class MemoryStore {
  readonly activeBackend: MemoryBackendKind;
  readonly diagnostics: MemoryStoreDiagnostics;
  readonly project: string;
  readonly engramClient?: EngramClient;
  readonly fts5Store: Fts5MemoryStore;

  private constructor(options: {
    readonly activeBackend: MemoryBackendKind;
    readonly diagnostics: MemoryStoreDiagnostics;
    readonly project: string;
    readonly engramClient?: EngramClient;
    readonly fts5Store: Fts5MemoryStore;
  }) {
    this.activeBackend = options.activeBackend;
    this.diagnostics = options.diagnostics;
    this.project = options.project;
    if (options.engramClient !== undefined) {
      this.engramClient = options.engramClient;
    }
    this.fts5Store = options.fts5Store;
  }

  static async open(options: MemoryStoreOptions = {}): Promise<MemoryStore> {
    const project = resolveDefaultProject(options.project, options.workspaceDir);
    const dbPath =
      options.dbPath ??
      (options.piHome
        ? path.join(options.piHome, "sessions", "memory.sqlite")
        : ":memory:");

    const fts5Store = new Fts5MemoryStore({
      dbPath,
      project,
      ...(options.workspaceDir !== undefined
        ? { workspaceDir: options.workspaceDir }
        : {}),
      ...(options.defaultProvenance !== undefined
        ? { defaultProvenance: options.defaultProvenance }
        : {}),
    });

    const trimmedEngramUrl = options.engramUrl?.trim();
    if (!trimmedEngramUrl) {
      return new MemoryStore({
        activeBackend: "fts5_fallback",
        project,
        fts5Store,
        diagnostics: {
          activeBackend: "fts5_fallback",
          project,
          dbPath,
          minEngramVersion: MIN_ENGRAM_VERSION,
          fallbackReason: "Engram URL not configured; using SQLite FTS5 fallback",
        },
      });
    }

    const engramClient = new EngramClient({
      baseUrl: trimmedEngramUrl,
      project,
      ...(options.workspaceDir !== undefined
        ? { workspaceDir: options.workspaceDir }
        : {}),
      ...(options.engramTimeoutMs !== undefined
        ? { timeoutMs: options.engramTimeoutMs }
        : {}),
      ...(options.fetchImpl !== undefined
        ? { fetchImpl: options.fetchImpl }
        : {}),
      ...(options.defaultProvenance !== undefined
        ? { defaultProvenance: options.defaultProvenance }
        : {}),
    });

    const compat = await engramClient.checkCompatibility();
    if (compat.compatible) {
      return new MemoryStore({
        activeBackend: "engram",
        project,
        engramClient,
        fts5Store,
        diagnostics: {
          activeBackend: "engram",
          project,
          dbPath,
          engramUrl: trimmedEngramUrl,
          ...(compat.version !== undefined
            ? { engramVersion: compat.version }
            : {}),
          minEngramVersion: MIN_ENGRAM_VERSION,
        },
      });
    }

    return new MemoryStore({
      activeBackend: "fts5_fallback",
      project,
      engramClient,
      fts5Store,
      diagnostics: {
        activeBackend: "fts5_fallback",
        project,
        dbPath,
        engramUrl: trimmedEngramUrl,
        ...(compat.version !== undefined
          ? { engramVersion: compat.version }
          : {}),
        minEngramVersion: MIN_ENGRAM_VERSION,
        fallbackReason:
          compat.reason ??
          `Engram at ${trimmedEngramUrl} failed compatibility check (>= ${MIN_ENGRAM_VERSION})`,
      },
    });
  }

  async currentProject(
    options?: MemoryCallOptions,
  ): Promise<CurrentProjectInfo> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.mem_current_project(options);
    }
    return this.fts5Store.currentProject();
  }

  async search(
    input: MemorySearchInput,
    options?: MemoryCallOptions,
  ): Promise<readonly MemoryObservation[]> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.mem_search(input, options);
    }
    return this.fts5Store.search(input);
  }

  async timeline(
    input: MemoryTimelineInput,
    options?: MemoryCallOptions,
  ): Promise<readonly MemoryObservation[]> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.mem_timeline(input, options);
    }
    return this.fts5Store.timeline(input);
  }

  async getObservation(
    id: string,
    options?: MemoryCallOptions,
  ): Promise<MemoryObservation | null> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.mem_get_observation(id, options);
    }
    return this.fts5Store.getObservation(id);
  }

  async getObservations(
    ids: readonly string[],
    options?: MemoryCallOptions,
  ): Promise<readonly MemoryObservation[]> {
    if (this.activeBackend === "engram" && this.engramClient) {
      const results: MemoryObservation[] = [];
      for (const id of ids) {
        const obs = await this.engramClient.mem_get_observation(id, options);
        if (obs) {
          results.push(obs);
        }
      }
      return results;
    }
    return this.fts5Store.getObservations(ids);
  }

  async save(
    input: MemorySaveInput,
    options?: MemoryCallOptions,
  ): Promise<MemoryObservation> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.mem_save(input, options);
    }
    return this.fts5Store.save(input);
  }

  async saveSessionSummary(
    input: MemorySessionSummaryInput,
    options?: MemoryCallOptions,
  ): Promise<MemorySessionSummaryRecord> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.mem_session_summary(input, options);
    }
    return this.fts5Store.saveSessionSummary(input);
  }

  async listSessionSummaries(
    limit = 10,
    project?: string,
    options?: MemoryCallOptions,
  ): Promise<readonly MemorySessionSummaryRecord[]> {
    if (this.activeBackend === "engram" && this.engramClient) {
      return this.engramClient.listSessionSummaries(limit, project, options);
    }
    return this.fts5Store.listSessionSummaries(limit, project);
  }

  listCogneeOutbox(limit = 50): readonly CogneeOutboxEntry[] {
    return this.fts5Store.listCogneeOutbox(limit);
  }

  formatContext(
    observations: readonly MemoryObservation[],
    options?: { readonly maxItems?: number },
  ): string {
    return formatMemoryContext(observations, options);
  }

  close(): void {
    this.fts5Store.close();
  }
}

export async function createMemoryStore(
  options: MemoryStoreOptions = {},
): Promise<MemoryStore> {
  return MemoryStore.open(options);
}

export { formatMemoryContext };
