import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type Context,
  type ConversationId,
  defineExtension,
  defineTask,
  defineTool,
  type Extension,
  GenerationTask,
  GoalDoc,
  type HarnessManifest,
  hook,
  hookTask,
  int,
  type JsonObject,
  type JsonValue,
  obj,
  opt,
  RsiSessionHarnessDoc,
  str,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@harsi/core";
import { createExtendedCodingTools } from "./extended-coding-tools.js";
import { seedToolGuidance } from "./guidance.js";
import { type ModelProfile, resolveModelProfile } from "./model-profile.js";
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
  "sh.run": "bash",
  "sh.spawn_bg": "bash",
};

export interface ReplExtensionOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly manifest?: HarnessManifest;
  readonly modelProfile?: ModelProfile;
  readonly modelId?: string;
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

  const supervisors = new Map<string, ReplSupervisor>();
  const initializedFromFork = new Set<string>();
  const dirtyConversations = new Set<string>();
  let guidanceSeeded = false;
  let wfRunSeq = 0;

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
  ): Promise<unknown> => {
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

  const replExecTool = defineTool({
    name: "repl_exec",
    description:
      "Execute stateful Python 3 code in the sandboxed IPython REPL with access to workspace and orchestration namespaces.",
    parameters: obj({
      code: str(),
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
      if (!options.modelProfile) {
        const agent = await api.agent(context);
        if (agent.model?.modelId) {
          const resolved = resolveModelProfile(agent.model.modelId, options.manifest);
          await supervisor.configure({ modelProfile: resolved.profile });
        }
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

      const result = await supervisor.exec(args.code, {
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        onToolCall: (req) => handleWorkerToolCall(req, api, context),
      });

      dirtyConversations.add(convKey);
      const text = formatReplOutput(result);
      const details: Record<string, JsonValue> = {
        ok: result.ok,
        cell: result.cell,
        truncated: result.truncated,
        stdout: result.stdout,
        stderr: result.stderr,
        resultRepr: result.resultRepr,
        unawaitedHint: result.unawaitedHint ?? false,
      };
      return {
        output: [{ type: "text", text }],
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

  const promptSections = createPromptSections({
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
    afterRun: async (run, api) => {
      const key = String(api.conversationId);
      if (!dirtyConversations.has(key) || !supervisors.has(key)) {
        return { tasks: [] };
      }
      return {
        tasks: [
          hookTask(replSnapshotTask, {
            conversationId: Number(api.conversationId),
            entryId: String(run.last),
            pinned: false,
          }),
        ],
      };
    },
  });

  const extension = defineExtension({
    name: "harsi-repl",
    tools: [replExecTool, ...codingTools],
    sections: promptSections,
    hooks: [generationHook],
    tasks: [replSnapshotTask],
  });

  return {
    extension,
    replExecTool,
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
    shutdownAll: async () => {
      const all = [...supervisors.values()];
      supervisors.clear();
      await Promise.all(all.map((sup) => sup.shutdown()));
    },
  };
}
