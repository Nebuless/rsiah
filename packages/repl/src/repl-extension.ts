import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentDoc,
  type CompactionResult,
  type CompactionStatus,
  CompactionTask,
  type Context,
  type ConversationId,
  defineExtension,
  defineTask,
  defineTool,
  estimateContextTokens,
  type Extension,
  GenerationTask,
  GoalDoc,
  type HarnessManifest,
  hook,
  hookTask,
  type HookTask,
  int,
  type JsonObject,
  type JsonValue,
  LiveDoc,
  obj,
  opt,
  RsiSessionHarnessDoc,
  str,
  section,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@harsi/core";
import { createExtendedCodingTools } from "./extended-coding-tools.js";
import { createFreehandBashTool } from "./freehand-bash.js";
import { McpBridge, StdioMcpAdapter, type McpToolAdapter } from "./mcp-bridge.js";
import { seedToolGuidance } from "./guidance.js";
import {
  computeAutoCompactThresholdTokens,
  formatCellBudgetHint,
  getModelProfileConfig,
  type ModelMetadataLike,
  type ModelProfile,
  type ModelProfileConfig,
  resolveModelProfile,
} from "./model-profile.js";
import { createPromptSections } from "./prompt-assembly.js";
import {
  ReplSupervisor,
  type RestoreResult,
  type SnapshotRecord,
  type WorkerToolCallRequest,
} from "./supervisor.js";

const HOST_TOOL_MAP: Readonly<Record<string, string>> = {
  "fs.read": "read",
  "fs.write": "write",
  "fs.edit": "edit",
  "fs.glob": "glob",
  "fs.grep": "grep",
  "fs.ls": "ls",
  "sh.run": "sh_exec",
  "sh.spawn_bg": "sh_exec",
};

export interface AutoCompactTriggerEvent {
  readonly conversationId: ConversationId;
  readonly estimatedTokens: number;
  readonly contextWindow: number;
  readonly thresholdTokens: number;
  readonly thresholdRatio: number;
  readonly compactionTaskId: TaskId<CompactionResult> | null;
  readonly lastEntryId: string;
}

export interface ReplExtensionOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly minimalPrompt?: boolean;
  readonly onHostRpc?: () => void;
  readonly mcpServers?: Readonly<Record<string, import("@harsi/core").McpServerConfig>>;
  readonly mcpAdapters?: Readonly<Record<string, McpToolAdapter>>;
  readonly mcpTimeoutMs?: number;
  readonly manifest?: HarnessManifest;
  readonly modelProfile?: ModelProfile;
  readonly modelId?: string;
  /** Override soft per-turn REPL cell budget (`null` disables, `undefined` uses resolved profile default). */
  readonly maxCellsSoftWarning?: number | null;
  /** Override auto-compaction context-window ratio (`null` disables, `undefined` uses resolved profile default). */
  readonly autoCompactThresholdRatio?: number | null;
  /** Fallback context window (tokens) if the active model metadata omits `contextWindow`. */
  readonly contextWindow?: number;
  /** Whether auto-compaction schedules a background Pi Durable `CompactionTask` (default `true`). */
  readonly autoCompactTriggerCompaction?: boolean;
  /** Optional callback invoked when auto-compaction threshold is crossed at a turn boundary. */
  readonly onAutoCompact?: (event: AutoCompactTriggerEvent) => void | Promise<void>;
  readonly role?: string;
  readonly roleBody?: string;
  readonly instructions?: string;
  readonly includeInstructionsSection?: boolean;
  readonly allowedNamespaces?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly readOnly?: boolean;
  readonly networkAccess?: boolean;
  readonly noSandbox?: boolean;
  readonly pythonBin?: string;
  readonly pythonKernelRoot?: string;
  readonly configuredGatePaths?: readonly string[];
  readonly guidanceDir?: string;
  readonly spillDir?: string;
  readonly snapshotDir?: string;
  readonly defaultTimeoutMs?: number;
  readonly autoSeedGuidance?: boolean;
  readonly namespaceHandlers?: Readonly<
    Record<string, (args: Record<string, unknown>, api: ToolExecutionApi, context: Context) => Promise<unknown>>
  >;
}

export interface ReplExtensionController {
  readonly extension: Extension;
  readonly replExecTool: ToolRegistration;
  readonly bashTool: ToolRegistration;
  readonly codingTools: readonly ToolRegistration[];
  readonly getSupervisor: (
    conversationId: ConversationId | string,
    overrideWorkspaceDir?: string,
  ) => ReplSupervisor;
  readonly hasSupervisor: (conversationId: ConversationId | string) => boolean;
  readonly snapshotTurnBoundary: (
    conversationId: ConversationId | string,
    entryId: string,
    pinned?: boolean,
  ) => Promise<SnapshotRecord | null>;
  readonly restoreForkSnapshot: (
    conversationId: ConversationId | string,
    parentConversationId: ConversationId | string,
    atEntryId: string,
  ) => Promise<RestoreResult>;
  readonly getTurnCellCount: (conversationId: ConversationId | string) => number;
  readonly getAutoCompactHistory: () => readonly AutoCompactTriggerEvent[];
  readonly shutdownAll: () => Promise<void>;
}

type SnapshotTaskInput = {
  readonly conversationId: number;
  readonly entryId: string;
  readonly pinned: boolean;
};

type SnapshotTaskState = {
  readonly phase: "run";
};

type AutoCompactCheckTaskInput = {
  readonly conversationId: number;
  readonly lastEntryId: string;
  readonly contextWindow: number;
  readonly thresholdRatio: number;
};

type AutoCompactCheckTaskState = {
  readonly phase: "run";
};

type AutoCompactCheckTaskResult = {
  readonly triggered: boolean;
  readonly estimatedTokens: number;
  readonly thresholdTokens: number | null;
  readonly compactionTaskId: TaskId<CompactionResult> | null;
};

interface TurnCellState {
  readonly runKey: string;
  readonly cellCount: number;
  readonly budgetHintEmitted: boolean;
}

async function admitCompactionTask(
  tx: Tx,
  conversationId: ConversationId,
  reason: "threshold" | "manual",
  instructions?: string,
): Promise<TaskId<CompactionResult> | undefined> {
  const live = await tx.doc(LiveDoc, conversationId);
  if (live.compactions !== undefined && live.compactions.length > 0) {
    return undefined;
  }
  const input = {
    reason,
    ...(instructions !== undefined ? { instructions } : {}),
  };
  const taskId = await tx.createTask(CompactionTask, input, {
    ownership: { kind: "conversation" },
    conversationId,
    background: reason !== "manual",
  });
  const status: CompactionStatus = {
    taskId,
    trigger: reason,
    blocking: false,
    attempt: 1,
  };
  live.compactions = live.compactions ? [...live.compactions, status] : [status];
  return taskId;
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

function sanitizeConvKey(id: ConversationId | string): string {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "default";
}

async function readParentSnapshotBuffer(
  piHome: string,
  parentConvId: string,
  atEntryId: string,
): Promise<{ record: SnapshotRecord; buffer: Buffer } | null> {
  const snapshotDir = path.join(
    path.resolve(piHome),
    "sessions",
    "snapshots",
    sanitizeConvKey(parentConvId),
  );
  const manifestPath = path.join(snapshotDir, "manifest.json");
  let records: SnapshotRecord[] = [];
  try {
    const raw = await readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as { records?: SnapshotRecord[] };
    if (Array.isArray(parsed.records)) {
      records = parsed.records;
    }
  } catch {
    return null;
  }

  if (records.length === 0) {
    return null;
  }

  const exact = records.find((r) => r.entryId === atEntryId);
  let target: SnapshotRecord | undefined = exact;

  if (!target) {
    const targetNum = Number(atEntryId);
    if (Number.isFinite(targetNum)) {
      let bestNum = -Infinity;
      for (const rec of records) {
        const recNum = Number(rec.entryId);
        if (Number.isFinite(recNum) && recNum <= targetNum && recNum >= bestNum) {
          bestNum = recNum;
          target = rec;
        }
      }
    }
  }

  if (!target) {
    return null;
  }

  const buffer = await readFile(path.join(snapshotDir, target.fileName));
  return { record: target, buffer };
}

function formatReplOutput(res: {
  ok: boolean;
  stdout: string;
  stderr: string;
  resultRepr: string | null;
  error?: string;
  formattedError?: string;
}): string {
  if (!res.ok) {
    return res.formattedError ?? res.error ?? "Python execution error";
  }
  const parts: string[] = [];
  if (res.stdout) {
    parts.push(res.stdout.replace(/\n$/, ""));
  }
  if (res.resultRepr !== null && res.resultRepr !== undefined) {
    parts.push(res.resultRepr);
  }
  if (res.stderr) {
    parts.push(`[stderr]\n${res.stderr.replace(/\n$/, "")}`);
  }
  return parts.length > 0 ? parts.join("\n") : "(ok)";
}

/**
 * Build the `ReplExtension` (Pi Durable `Extension` registering `repl_exec`,
 * `ExtendedCodingTools`, turn-boundary snapshots, fork rewind hooks, and the
 * cache-stable 8-section prompt assembly) together with its lifecycle controller.
 */
export function createReplExtension(options: ReplExtensionOptions): ReplExtensionController {
  const piHome = path.resolve(options.piHome);
  const workspaceDir = path.resolve(options.workspaceDir);
  const guidanceDir =
    options.guidanceDir ?? path.join(piHome, "harness", "tools", "guidance");

  const resolvedProfile: ModelProfile = options.modelProfile
    ? options.modelProfile
    : options.modelId
      ? resolveModelProfile(options.modelId, options.manifest).profile
      : "frontier";

  const bridge = new McpBridge({
    ...Object.fromEntries(Object.entries(options.mcpServers ?? options.manifest?.mcpServers ?? {}).map(([name, config]) => [name, new StdioMcpAdapter(config)])),
    ...options.mcpAdapters,
  }, options.mcpTimeoutMs);
  const supervisors = new Map<string, ReplSupervisor>();
  const initializedFromFork = new Set<string>();
  const dirtyConversations = new Set<string>();
  const turnCellStates = new Map<string, TurnCellState>();
  const lastAutoCompactMessageCount = new Map<string, number>();
  const autoCompactHistory: AutoCompactTriggerEvent[] = [];
  let guidanceSeeded = false;
  let wfRunSeq = 0;

  const resolveEffectiveProfileConfig = (
    modelMeta?: ModelMetadataLike,
    fallbackModelId?: string,
  ): ModelProfileConfig => {
    const overrides = {
      maxCellsSoftWarning: options.maxCellsSoftWarning,
      autoCompactThresholdRatio: options.autoCompactThresholdRatio,
    };
    if (options.modelProfile) {
      return getModelProfileConfig(options.modelProfile, overrides);
    }
    if (modelMeta) {
      return resolveModelProfile(modelMeta, options.manifest, overrides);
    }
    if (fallbackModelId) {
      return resolveModelProfile(fallbackModelId, options.manifest, overrides);
    }
    return getModelProfileConfig(resolvedProfile, overrides);
  };

  const ensureGuidance = async () => {
    if (options.autoSeedGuidance === false || guidanceSeeded) {
      return;
    }
    guidanceSeeded = true;
    await seedToolGuidance(path.join(piHome, "harness"));
  };

  const getSupervisor = (
    conversationId: ConversationId | string,
    overrideWorkspaceDir?: string,
  ): ReplSupervisor => {
    const key = String(conversationId);
    const existing = supervisors.get(key);
    if (existing) {
      return existing;
    }
    const sup = new ReplSupervisor({
      piHome,
      workspaceDir: overrideWorkspaceDir ?? workspaceDir,
      convId: key,
      modelProfile: resolvedProfile,
      guidanceDir,
      ...(options.spillDir !== undefined
        ? { spillDir: path.join(options.spillDir, sanitizeConvKey(key)) }
        : {}),
      ...(options.snapshotDir !== undefined
        ? { snapshotDir: path.join(options.snapshotDir, sanitizeConvKey(key)) }
        : {}),
      ...(options.allowedNamespaces !== undefined
        ? { allowedNamespaces: options.allowedNamespaces }
        : {}),
      ...(options.allowedTools !== undefined ? { allowedTools: options.allowedTools } : {}),
      readOnly: options.readOnly ?? true,
      networkAccess: options.networkAccess ?? false,
      noSandbox: options.noSandbox ?? false,
      ...(options.pythonBin !== undefined ? { pythonBin: options.pythonBin } : {}),
      ...(options.pythonKernelRoot !== undefined
        ? { pythonKernelRoot: options.pythonKernelRoot }
        : {}),
      ...(options.defaultTimeoutMs !== undefined
        ? { defaultTimeoutMs: options.defaultTimeoutMs }
        : {}),
    });
    supervisors.set(key, sup);
    return sup;
  };

  const restoreForkSnapshot = async (
    conversationId: ConversationId | string,
    parentConversationId: ConversationId | string,
    atEntryId: string,
  ): Promise<RestoreResult> => {
    await ensureGuidance();
    const sup = getSupervisor(conversationId);
    await sup.start();
    const parentSnap = await readParentSnapshotBuffer(
      piHome,
      String(parentConversationId),
      atEntryId,
    );
    if (!parentSnap) {
      return { restored: false };
    }
    // Import parent snapshot buffer into this supervisor's manifest via restore RPC
    const snapshotDir = path.join(piHome, "sessions", "snapshots", sanitizeConvKey(String(conversationId)));
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(snapshotDir, { recursive: true });
    const fileName = `000001-fork-${sanitizeConvKey(atEntryId)}.snap`;
    await writeFile(path.join(snapshotDir, fileName), parentSnap.buffer);
    const forkRecord: SnapshotRecord = {
      snapshotId: `snap-1-fork-${sanitizeConvKey(atEntryId)}`,
      entryId: atEntryId,
      seq: 1,
      createdAt: new Date().toISOString(),
      pinned: true,
      fileName,
      byteSize: parentSnap.buffer.byteLength,
      meta: parentSnap.record.meta,
    };
    await writeFile(
      path.join(snapshotDir, "manifest.json"),
      JSON.stringify({ seq: 1, records: [forkRecord] }, null, 2),
      "utf8",
    );
    return sup.restore(forkRecord.snapshotId);
  };

  const handleWorkerToolCall = async (
    req: WorkerToolCallRequest,
    api: ToolExecutionApi,
    context: Context,
    attachments: { type: "image"; data: string; mimeType: string }[],
    truncation: { value: boolean },
  ): Promise<unknown> => {
    options.onHostRpc?.();
    if (["mcp.list_servers", "mcp.list_tools", "mcp.describe", "mcp.call"].includes(req.qualifiedName)) {
      const nested = await api.executeTool(req.qualifiedName, { payload: JSON.stringify(req.args) }, context);
      if (nested.isError) throw new Error(nested.diagnostics.map((d) => d.message).filter(Boolean).join("; ") || "MCP request failed");
      return nested.details ?? nested.structuredOutput ?? {};
    }
    if (req.qualifiedName === "media.view") {
      if (attachments.length >= 4) {
        truncation.value = true;
        return { attached: false, message: "Image limit reached (4 per cell)" };
      }
      const nested = await api.executeTool("media.view", toJsonObject(req.args), context);
      if (nested.isError) {
        throw new Error(nested.diagnostics.map((d) => d.message).filter(Boolean).join("; ") || "Image read failed");
      }
      const result = nested.details as { data: string; mimeType: string; bytes: number };
      attachments.push({ type: "image", data: result.data, mimeType: result.mimeType });
      return { attached: true, mimeType: result.mimeType, bytes: result.bytes };
    }
    const customHandler = options.namespaceHandlers?.[req.qualifiedName];
    if (customHandler) {
      return customHandler(req.args, api, context);
    }

    const mappedHostTool = HOST_TOOL_MAP[req.qualifiedName];
    if (mappedHostTool) {
      const nested = await api.executeTool(mappedHostTool, toJsonObject(req.args), context);
      if (nested.isError) {
        const diagMsg = nested.diagnostics.map((d) => d.message).filter(Boolean).join("; ");
        const fallback =
          typeof nested.structuredOutput === "string" ? nested.structuredOutput : "Tool execution failed";
        throw new Error(diagMsg || fallback);
      }
      if (req.qualifiedName === "fs.read") {
        return typeof nested.structuredOutput === "string"
          ? nested.structuredOutput
          : nested.details ?? "";
      }
      return nested.details ?? nested.structuredOutput ?? {};
    }

    // Check if an extension registered a Pi Durable tool matching qualifiedName or tool name.
    const agent = await api.agent(context);
    const matchingCallable = agent.callable.find(
      (t) => t.name === req.qualifiedName || t.name === req.tool,
    );
    if (matchingCallable) {
      const nested = await api.executeTool(matchingCallable.name, toJsonObject(req.args), context);
      if (nested.isError) {
        const diagMsg = nested.diagnostics.map((d) => d.message).filter(Boolean).join("; ");
        throw new Error(diagMsg || `Tool ${matchingCallable.name} failed`);
      }
      return nested.details ?? nested.structuredOutput ?? {};
    }

    // Built-in Phase 2 namespace handlers (`goal`, `harness`, `wf`, `mem`, `roles`, `subagents`, `refine`, `compact`).
    if (req.qualifiedName === "goal.status") {
      const doc = await api.snapshot(GoalDoc, api.conversationId, context);
      return doc ?? { activeGoal: null, status: "idle", updatedAt: 0 };
    }
    if (req.qualifiedName === "goal.checkpoint") {
      return api.commit(async (tx) => {
        const doc = await tx.doc(GoalDoc, api.conversationId);
        doc.updatedAt = api.now();
        return {
          status: doc.status,
          activeGoal: doc.activeGoal,
          note: String(req.args.note ?? ""),
        };
      }, context);
    }
    if (req.qualifiedName === "goal.complete") {
      return api.commit(async (tx) => {
        const doc = await tx.doc(GoalDoc, api.conversationId);
        doc.status = "completed";
        doc.updatedAt = api.now();
        return {
          status: doc.status,
          activeGoal: doc.activeGoal,
          summary: String(req.args.summary ?? ""),
        };
      }, context);
    }

    if (req.qualifiedName === "harness.list") {
      const doc = await api.snapshot(RsiSessionHarnessDoc, api.conversationId, context);
      return {
        activeCommitSha: doc?.activeCommitSha ?? "",
        tier1OverlayNotes: doc?.tier1OverlayNotes ?? [],
      };
    }
    if (req.qualifiedName === "harness.get") {
      const target = String(req.args.path ?? "");
      const resolved = path.resolve(piHome, "harness", target);
      if (!resolved.startsWith(path.join(piHome, "harness") + path.sep)) {
        throw new Error(`Invalid harness relative path: ${target}`);
      }
      const content = await readFile(resolved, "utf8");
      return { path: target, content };
    }
    if (req.qualifiedName === "harness.upsert_prompt_note") {
      const note = String(req.args.note ?? "");
      return api.commit(async (tx) => {
        const doc = await tx.doc(RsiSessionHarnessDoc, api.conversationId);
        const notes = [...doc.tier1OverlayNotes];
        if (!notes.includes(note)) {
          notes.push(note);
        }
        doc.tier1OverlayNotes = notes;
        doc.updatedAt = api.now();
        return { ok: true, notes };
      }, context);
    }
    if (req.qualifiedName === "harness.upsert_skill" || req.qualifiedName === "harness.delete") {
      return { ok: true, deferredToPhase5: true, tool: req.qualifiedName };
    }

    if (req.qualifiedName.startsWith("wf.")) {
      if (req.qualifiedName === "wf.status") {
        return { run_id: String(req.args.runId ?? ""), status: "running" };
      }
      if (req.qualifiedName === "wf.checkpoint") {
        return { ok: true, name: String(req.args.name ?? ""), status: "approved" };
      }
      wfRunSeq += 1;
      return { run_id: `wf-run-${wfRunSeq}`, status: "running" };
    }

    if (req.qualifiedName === "mem.current_project") {
      return { project: path.basename(workspaceDir), workspaceDir };
    }
    if (req.qualifiedName.startsWith("mem.")) {
      return { items: [], ok: true, tool: req.qualifiedName };
    }
    if (req.qualifiedName === "roles.list") {
      return { roles: ["scout", "researcher", "oracle", "developer", "reviewer"] };
    }
    if (req.qualifiedName.startsWith("roles.")) {
      return { ok: true, role: req.args.name ?? options.role ?? "developer" };
    }
    if (req.qualifiedName.startsWith("subagents.")) {
      return { ok: true, items: [], tool: req.qualifiedName };
    }
    if (req.qualifiedName.startsWith("refine.")) {
      return { ok: true, status: "idle", tool: req.qualifiedName };
    }
    if (req.qualifiedName === "compact.status") {
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const compactions = live?.compactions ?? [];
      return {
        ok: true,
        status: compactions.length > 0 ? "running" : "idle",
        compactions: toJsonValue(compactions),
        ...(live?.compactionFailure
          ? { failure: toJsonValue(live.compactionFailure) }
          : {}),
      };
    }
    if (req.qualifiedName === "compact.run") {
      const instructions =
        typeof req.args.instructions === "string" && req.args.instructions.trim().length > 0
          ? req.args.instructions
          : undefined;
      const taskId = await api.commit(
        (tx) => admitCompactionTask(tx, api.conversationId, "manual", instructions),
        context,
      );
      return {
        ok: true,
        status: "running",
        alreadyRunning: taskId === undefined,
        ...(taskId !== undefined ? { taskId: Number(taskId) } : {}),
      };
    }
    if (req.qualifiedName.startsWith("compact.")) {
      return { ok: true, status: "idle", tool: req.qualifiedName };
    }

    throw new Error(`Unsupported worker tool call: ${req.qualifiedName}`);
  };

  const codingTools = createExtendedCodingTools({
    workspaceDir,
    piHome,
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.configuredGatePaths !== undefined
      ? { configuredGatePaths: options.configuredGatePaths }
      : {}),
  });

  const mcpTools = ["mcp.list_servers", "mcp.list_tools", "mcp.describe", "mcp.call"].map((name) => defineTool({
    name,
    description: "Execute an MCP operation through the guarded host bridge.",
    parameters: obj({ payload: str() }),
    callers: ["tools"],
    replay: "unsafe",
    execute: async (args, api) => {
      const supervisor = getSupervisor(api.conversationId);
      if (!supervisor.isToolPermitted(name)) throw new Error("MCP namespace is not permitted for the current role");
      const result = await bridge.execute(name, JSON.parse(args.payload) as Record<string, unknown>, supervisor.readOnly);
      return { output: [{ type: "text" as const, text: JSON.stringify(result) }], details: { value: toJsonValue(result) } };
    },
  }));

  const replExecTool = defineTool({
    name: "repl_exec",
    description:
      "Execute stateful Python 3 code in the sandboxed IPython REPL with access to workspace and orchestration namespaces.",
    parameters: obj({
      code: str(),
      description: opt(str()),
      timeoutMs: opt(int({ minimum: 100, maximum: 600_000 })),
    }),
    callers: ["model"],
    replay: "unsafe",
    execute: async (args, api, context) => {
      await ensureGuidance();
      const convKey = String(api.conversationId);
      const isNewSupervisor = !supervisors.has(convKey);
      const supervisor = getSupervisor(api.conversationId, api.env?.cwd);

      // Update profile dynamically if resolved agent specifies a model and caller didn't force one.
      const agent = await api.agent(context);
      const modelMeta = agent.model
        ? (api.models.getModel(agent.model.provider, agent.model.modelId) ?? {
            id: agent.model.modelId,
          })
        : undefined;
      const effectiveConfig = resolveEffectiveProfileConfig(modelMeta, options.modelId);
      if (!options.modelProfile && agent.model?.modelId) {
        await supervisor.configure({ modelProfile: effectiveConfig.profile });
      }

      if (isNewSupervisor && !initializedFromFork.has(convKey)) {
        initializedFromFork.add(convKey);
        const convRecord = await api.commit(
          (tx) => tx.conversation(api.conversationId),
          context,
        );
        if (convRecord?.parent) {
          await restoreForkSnapshot(
            api.conversationId,
            convRecord.parent.conversationId,
            String(convRecord.parent.at),
          );
        }
      }

      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const runKey =
        live?.run?.first !== undefined
          ? `first:${String(live.run.first)}`
          : live?.run?.taskId !== undefined
            ? `task:${String(live.run.taskId)}`
            : "default";
      const prevTurnState = turnCellStates.get(convKey);
      const sameRun = prevTurnState && prevTurnState.runKey === runKey;
      const turnCellCount = sameRun ? prevTurnState.cellCount + 1 : 1;
      const budgetHintAlreadyEmitted = sameRun ? prevTurnState.budgetHintEmitted : false;

      const attachments: { type: "image"; data: string; mimeType: string }[] = [];
      const truncation = { value: false };
      const result = await supervisor.exec(args.code, {
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        onToolCall: (req) => handleWorkerToolCall(req, api, context, attachments, truncation),
      });

      dirtyConversations.add(convKey);
      const budget = effectiveConfig.maxCellsSoftWarning;
      const budgetReached =
        budget !== undefined &&
        budget > 0 &&
        turnCellCount >= budget &&
        !budgetHintAlreadyEmitted;
      turnCellStates.set(convKey, {
        runKey,
        cellCount: turnCellCount,
        budgetHintEmitted: budgetHintAlreadyEmitted || budgetReached,
      });
      const baseText = formatReplOutput(result) + (truncation.value ? "\nImage attachments truncated: maximum 4 per cell." : "");
      const text = budgetReached
        ? `${baseText}\n${formatCellBudgetHint(turnCellCount, budget)}`
        : baseText;
      const details: Record<string, JsonValue> = {
        ok: result.ok,
        cell: result.cell,
        turnCell: turnCellCount,
        cellBudgetWarning: budgetReached,
        truncated: result.truncated,
        stdout: result.stdout,
        stderr: result.stderr,
        resultRepr: result.resultRepr,
        unawaitedHint: result.unawaitedHint ?? false,
      };
      const description = args.description?.replace(/\s+/g, " ").trim().slice(0, 140).trim();
      if (description) details.description = description;
      return {
        output: [{ type: "text", text }, ...attachments],
        isError: !result.ok,
        details,
      };
    },
  });

  const replSnapshotTask = defineTask<
    SnapshotTaskInput,
    SnapshotTaskState,
    { readonly snapshotId: string | null }
  >({
    name: "harsi.repl.snapshot",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const key = String(task.input.conversationId);
        let snapshotId: string | null = null;
        if (supervisors.has(key)) {
          const sup = supervisors.get(key)!;
          const rec = await sup.snapshot({
            entryId: task.input.entryId,
            ...(task.input.pinned !== undefined ? { pinned: task.input.pinned } : {}),
          });
          snapshotId = rec.snapshotId;
          dirtyConversations.delete(key);
        }
        await runtime.commit(
          async () => ({
            status: "terminal" as const,
            outcome: { status: "completed" as const, result: { snapshotId } },
          }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        async () => ({ status: "terminal" as const, outcome: { status: "aborted" as const } }),
        context,
      );
    },
  });

  const replAutoCompactCheckTask = defineTask<
    AutoCompactCheckTaskInput,
    AutoCompactCheckTaskState,
    AutoCompactCheckTaskResult
  >({
    name: "harsi.repl.auto_compact_check",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const view = await runtime.context(runtime.conversationId, context);
        const estimate = estimateContextTokens(view.messages);
        const thresholdTokens = computeAutoCompactThresholdTokens(
          task.input.contextWindow,
          task.input.thresholdRatio,
        );
        let triggered = false;
        let compactionTaskId: TaskId<CompactionResult> | null = null;

        const convKey = String(runtime.conversationId);
        if (thresholdTokens !== undefined && estimate.tokens < thresholdTokens) {
          lastAutoCompactMessageCount.delete(convKey);
        }
        const prevCompactMsgCount = lastAutoCompactMessageCount.get(convKey);
        const hasEligibleCut =
          view.messages.length >= 3 &&
          (prevCompactMsgCount === undefined ||
            view.messages.length < prevCompactMsgCount ||
            view.messages.length >= prevCompactMsgCount + 2);

        if (
          thresholdTokens !== undefined &&
          estimate.tokens >= thresholdTokens &&
          hasEligibleCut
        ) {
          const agent = await runtime.agent(context);
          const modelKey = agent.model
            ? `${agent.model.provider}/${agent.model.modelId}`
            : undefined;
          const convModel = modelKey ? agent.compaction?.modelOverrides?.[modelKey] : undefined;
          const harnessModel = modelKey
            ? runtime.settings.compaction.modelOverrides?.[modelKey]
            : undefined;
          const effectiveEnabled =
            convModel?.enabled ??
            (agent.compaction?.enabled === false
              ? false
              : (harnessModel?.enabled ??
                  agent.compaction?.enabled ??
                  runtime.settings.compaction.enabled));
          const effectiveKeepRecentTokens =
            convModel?.keepRecentTokens ??
            harnessModel?.keepRecentTokens ??
            agent.compaction?.keepRecentTokens ??
            runtime.settings.compaction.keepRecentTokens ??
            20_000;
          const compactionEnabled =
            effectiveEnabled !== false && estimate.tokens > effectiveKeepRecentTokens;
          if (compactionEnabled) {
            triggered = true;
            lastAutoCompactMessageCount.set(convKey, view.messages.length);
            let createdTaskId: TaskId<CompactionResult> | undefined;
            if (options.autoCompactTriggerCompaction !== false) {
              await runtime.commit(async (tx) => {
                createdTaskId = await admitCompactionTask(
                  tx,
                  runtime.conversationId,
                  "threshold",
                );
                return undefined;
              }, context);
            }
            if (createdTaskId !== undefined) {
              compactionTaskId = createdTaskId;
            }
            const event: AutoCompactTriggerEvent = {
              conversationId: runtime.conversationId,
              estimatedTokens: estimate.tokens,
              contextWindow: task.input.contextWindow,
              thresholdTokens,
              thresholdRatio: task.input.thresholdRatio,
              compactionTaskId,
              lastEntryId: task.input.lastEntryId,
            };
            autoCompactHistory.push(event);
            if (options.onAutoCompact) {
              try {
                await options.onAutoCompact(event);
              } catch (err) {
                runtime.report(err, { kind: "extension", extension: "harsi-repl" });
              }
            }
          }
        }

        await runtime.commit(
          async () => ({
            status: "terminal" as const,
            outcome: {
              status: "completed" as const,
              result: {
                triggered,
                estimatedTokens: estimate.tokens,
                thresholdTokens: thresholdTokens ?? null,
                compactionTaskId,
              },
            },
          }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        async () => ({ status: "terminal" as const, outcome: { status: "aborted" as const } }),
        context,
      );
    },
  });

  const fullPromptSections = createPromptSections({
    piHome,
    modelProfile: resolvedProfile,
    ...(options.allowedNamespaces !== undefined
      ? { allowedNamespaces: options.allowedNamespaces }
      : {}),
    ...(options.roleBody !== undefined ? { roleBody: options.roleBody } : {}),
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.includeInstructionsSection !== undefined
      ? { includeInstructionsSection: options.includeInstructionsSection }
      : {}),
  });

  const promptSections = options.minimalPrompt
    ? [fullPromptSections[0]!, section("repl-primer", () => "Use repl_exec to run Python in the workspace."), fullPromptSections[3]!]
    : fullPromptSections;

  const generationHook = hook(GenerationTask, {
    afterTools: async (_assistant, results, api) => {
      const key = String(api.conversationId);
      if (!dirtyConversations.has(key) || !supervisors.has(key)) {
        return { tasks: [] };
      }
      const lastResultId = results[results.length - 1];
      if (lastResultId === undefined) {
        return { tasks: [] };
      }
      return {
        tasks: [
          hookTask(replSnapshotTask, {
            conversationId: Number(api.conversationId),
            entryId: String(lastResultId),
            pinned: false,
          }),
        ],
      };
    },
    afterRun: async (run, api, context) => {
      const key = String(api.conversationId);
      turnCellStates.delete(key);

      const tasks: HookTask[] = [];
      if (dirtyConversations.has(key) && supervisors.has(key)) {
        tasks.push(
          hookTask(replSnapshotTask, {
            conversationId: Number(api.conversationId),
            entryId: String(run.last),
            pinned: false,
          }),
        );
      }

      const agentState = await api.snapshot(AgentDoc, api.conversationId, context);
      const modelRef = agentState?.model;
      const model = modelRef
        ? api.models.getModel(modelRef.provider, modelRef.modelId)
        : undefined;
      const effectiveConfig = resolveEffectiveProfileConfig(
        model ?? (modelRef ? { id: modelRef.modelId } : undefined),
        options.modelId,
      );
      const contextWindow = model?.contextWindow ?? options.contextWindow;
      if (
        effectiveConfig.autoCompactThresholdRatio !== undefined &&
        contextWindow !== undefined &&
        contextWindow > 0
      ) {
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        if (!live?.compactions || live.compactions.length === 0) {
          tasks.push(
            hookTask(replAutoCompactCheckTask, {
              conversationId: Number(api.conversationId),
              lastEntryId: String(run.last),
              contextWindow,
              thresholdRatio: effectiveConfig.autoCompactThresholdRatio,
            }),
          );
        }
      }

      return { tasks };
    },
  });

  const bashTool = createFreehandBashTool({
    piHome: options.piHome,
    workspaceDir: options.workspaceDir,
    ...(options.role !== undefined ? { role: options.role } : {}),
  });

  const extension = defineExtension({
    name: "harsi-repl",
    tools: [replExecTool, bashTool, ...codingTools, ...mcpTools],
    sections: promptSections,
    hooks: [generationHook],
    tasks: [replSnapshotTask, replAutoCompactCheckTask],
  });

  return {
    extension,
    replExecTool,
    bashTool,
    codingTools,
    getSupervisor,
    hasSupervisor: (id) => supervisors.has(String(id)),
    snapshotTurnBoundary: async (id, entryId, pinned) => {
      const key = String(id);
      if (!supervisors.has(key)) {
        return null;
      }
      const sup = supervisors.get(key)!;
      const rec = await sup.snapshot({
        entryId,
        ...(pinned !== undefined ? { pinned } : {}),
      });
      dirtyConversations.delete(key);
      return rec;
    },
    restoreForkSnapshot,
    getTurnCellCount: (id) => turnCellStates.get(String(id))?.cellCount ?? 0,
    getAutoCompactHistory: () => [...autoCompactHistory],
    shutdownAll: async () => {
      bridge.close();
      const all = [...supervisors.values()];
      supervisors.clear();
      turnCellStates.clear();
      await Promise.all(all.map((sup) => sup.shutdown()));
    },
  };
}
