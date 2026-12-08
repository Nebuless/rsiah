import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  AgentDoc,
  type AutocompleteIndex,
  BACKGROUND_CONTEXT,
  type Context,
  type ContextPreviewResult,
  type ConversationId,
  type ConversationView,
  type CustomProviderCommand,
  GoalDoc,
  type Harness,
  type HarsiHostClient,
  type HostConversationUpdate,
  type HostStatusSnapshot,
  type HostModifiedFile,
  type HostSessionSummary,
  type HostTaskGraphNode,
  type HostTaskGraphSnapshot,
  LiveDoc,
  type LiveState,
  MODEL_THINKING_LEVELS,
  type ModelProfileTier,
  type ModelThinkingLevel,
  type QueuedPromptSummary,
  RsiSessionHarnessDoc,
  type SimRecordSummary,
  type ShellEscapeResult,
  type SkillManagementCommand,
  type SubmitPromptOptions,
  type UsageState,
  Watch,
  type WatchHandle,
} from "@harsi/core";
import { detectSandboxBackend, guardToolCommand, scanContent } from "@harsi/guardrails";
import { synthesizeSkill } from "@harsi/memory";
import {
  type CustomAuthMode,
  type CustomProtocolApi,
  type CustomProviderConfig,
  type CustomProviderSecret,
  discoverCustomProviderModels,
  readCustomProvidersAuth,
  readCustomProvidersConfig,
  readCustomProviderSyncFile,
  removeCustomProvider,
  syncModelsDevMetadata,
  toCustomProviderId,
  upsertCustomProvider,
} from "@harsi/providers";
import { previewContext as computePromptPreview } from "@harsi/repl";
import {
  type DiscoveredSkillSummary,
  listDiscoveredSkills,
  resolveDefaultAgentsHome,
  type RolesResolverController,
} from "@harsi/roles";
import { type WorkflowsEngine } from "@harsi/workflows";
import { parseAutonomousSlashCommand } from "./autonomous.js";
import { type CanaryMonitor } from "./canary.js";
import { type SimStore } from "./sim-store.js";

const execFileAsync = promisify(execFile);

/** Collect workspace changes without blocking the event loop. */
export async function collectModifiedFiles(workspaceDir: string): Promise<readonly HostModifiedFile[]> {
  try {
    const git = (args: string[]) => execFileAsync("git", args, {
      cwd: workspaceDir, timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    });
    // Only use the fallback for an unborn repository, not for arbitrary diff failures.
    const head = await git(["rev-parse", "--verify", "HEAD"]).then(() => true, () => false);
    const [diff, untracked] = await Promise.all([
      git(["diff", "--numstat", "-z", "--no-renames", ...(head ? ["HEAD"] : [])]),
      git(["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    const files: HostModifiedFile[] = [];
    for (const entry of diff.stdout.split("\0")) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (match) files.push({ path: match[3]!, added: Number(match[1]) || 0, removed: Number(match[2]) || 0 });
    }
    for (const file of untracked.stdout.split("\0")) {
      if (file) files.push({ path: file, added: 0, removed: 0, untracked: true });
    }
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).slice(0, 25);
  } catch {
    return [];
  }
}

export interface HarsiHostClientOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly agentsHome?: string;
  readonly harness: Harness;
  readonly simStore: SimStore;
  readonly canary: CanaryMonitor;
  readonly roles?: RolesResolverController;
  readonly workflows?: WorkflowsEngine;
  readonly activeConversationId?: ConversationId;
  readonly listSessionIds?: () => Promise<readonly ConversationId[]>;
  readonly onActiveConversationChanged?: (convId: ConversationId) => Promise<void>;
  readonly initialModel?: string;
  readonly initialModelProfile?: ModelProfileTier;
  readonly initialThinkingLevel?: ModelThinkingLevel;
  readonly noSandbox?: boolean;
  readonly context?: Context;
  readonly engramTopics?: () => Promise<readonly string[]> | readonly string[];
  readonly onAutonomousCommand?: (
    cmd: NonNullable<ReturnType<typeof parseAutonomousSlashCommand>>,
  ) => Promise<void> | void;
  readonly onSwitchModel?: (modelId: string) => Promise<void> | void;
  readonly onOAuthLogin?: (providerId: string) => Promise<void> | void;
  readonly initialHarnessSha?: string;
  readonly onCustomProvidersUpdated?: () => Promise<void> | void;
}

function defaultAutocompleteCommands(): readonly string[] {
  return [
    "/new",
    "/undo",
    "/clear",
    "/sessions",
    "/agents",
    "/subagents",
    "/workflow",
    "/workflows",
    "/wf",
    "/steer",
    "/queue",
    "/model",
    "/reasoning",
    "/role",
    "/skills",
    "/custom-provider",
    "/themes",
    "/theme",
    "/help",
    "/editor",
    "/copy",
    "/export",
    "/goal",
    "/heartbeat",
    "/autonomous",
    "/refine",
    "/harness diff",
    "/harness undo",
    "/rsi pause",
    "/rsi resume",
    "/preview-context",
    "/context",
    "/sim",
    "/doctor",
    "/login",
    "/logout",
  ];
}

async function listSkillsFromDisk(
  piHome: string,
  workspaceDir?: string,
  agentsHome?: string,
): Promise<readonly DiscoveredSkillSummary[]> {
  const discovery = await listDiscoveredSkills({
    piHome,
    ...(workspaceDir !== undefined ? { repoDir: workspaceDir } : {}),
    ...(agentsHome !== undefined ? { agentsHome } : {}),
    includeUntrustedProjectSkills: true,
  });
  return discovery.skills;
}

async function readDisabledSkillsSet(piHome: string): Promise<Set<string>> {
  const statePath = path.join(piHome, "harness", "skills", ".disabled.json");
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === "string"));
    }
  } catch {
    // Missing or unreadable disabled state defaults to all enabled
  }
  return new Set();
}

async function writeDisabledSkillsSet(
  piHome: string,
  disabled: ReadonlySet<string>,
): Promise<void> {
  const skillsDir = path.join(piHome, "harness", "skills");
  await mkdir(skillsDir, { recursive: true });
  const statePath = path.join(skillsDir, ".disabled.json");
  await writeFile(
    statePath,
    `${JSON.stringify([...disabled].sort(), null, 2)}\n`,
    "utf8",
  );
}

function parseCustomProtocol(value: unknown): CustomProtocolApi {
  if (
    value === "openai-completions" ||
    value === "openai-responses" ||
    value === "anthropic-messages" ||
    value === "google-generative-ai"
  ) {
    return value;
  }
  return "openai-completions";
}

function parseCustomAuthMode(value: unknown): CustomAuthMode | undefined {
  if (
    value === "api_key" ||
    value === "bearer" ||
    value === "x-api-key" ||
    value === "none"
  ) {
    return value;
  }
  return undefined;
}

function toTypedCustomProviderConfig(
  slug: string,
  payload: Readonly<Record<string, unknown>>,
): CustomProviderConfig {
  const baseUrl = String(payload.baseUrl ?? "");
  const protocol = parseCustomProtocol(payload.protocol);
  const authMode = parseCustomAuthMode(payload.authMode);
  const rawModels = Array.isArray(payload.models) ? payload.models : [];
  const models = rawModels.map((m) =>
    typeof m === "string"
      ? { id: m }
      : { id: String((m as { id?: unknown }).id ?? "default") },
  );
  const compat =
    typeof payload.compat === "object" && payload.compat !== null
      ? (payload.compat as Readonly<Record<string, unknown>>)
      : undefined;

  const base = {
    slug,
    name: String(payload.name ?? slug),
    baseUrl,
    models,
    ...(authMode ? { authMode } : {}),
    ...(typeof payload.envVar === "string" && payload.envVar.length > 0
      ? { envVar: payload.envVar }
      : {}),
  };

  if (protocol === "anthropic-messages") {
    return {
      ...base,
      protocol: "anthropic-messages",
      ...(compat ? { compat } : {}),
    };
  }
  if (protocol === "openai-responses") {
    return {
      ...base,
      protocol: "openai-responses",
      ...(compat ? { compat } : {}),
    };
  }
  if (protocol === "google-generative-ai") {
    return {
      ...base,
      protocol: "google-generative-ai",
      ...(compat ? { compat } : {}),
    };
  }
  return {
    ...base,
    protocol: "openai-completions",
    ...(compat ? { compat } : {}),
  };
}

async function listRelativeFilesBounded(
  rootDir: string,
  limit = 128,
): Promise<readonly string[]> {
  const results: string[] = [];

  async function walk(current: string, prefix: string): Promise<void> {
    if (results.length >= limit) {
      return;
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit) {
        return;
      }
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name === "dist"
      ) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  }

  await walk(rootDir, "");
  return results;
}

function normalizeHarnessSha(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return "uncommitted";
  }
  return /^[0-9a-f]{8,}$/i.test(trimmed) ? trimmed.slice(0, 7) : trimmed;
}

function readHeadShaSync(harnessDir: string): string {
  try {
    const stdout = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: harnessDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return normalizeHarnessSha(stdout);
  } catch {
    return "uncommitted";
  }
}

async function readHeadSha(harnessDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: harnessDir,
    });
    return normalizeHarnessSha(stdout);
  } catch {
    return "uncommitted";
  }
}

function sumUsageUsd(usage: UsageState): number {
  let total = 0;
  for (const item of Object.values(usage.models)) {
    total += item.cost.total;
  }
  for (const item of Object.values(usage.tools)) {
    total += item.cost.total;
  }
  return total;
}

function summarizeThinkingText(raw: string, maxChars = 96): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }

  // Prefer the most recent markdown bold topic/heading if the model structures its thinking
  const boldMatches = Array.from(trimmed.matchAll(/\*\*([^*\n]{4,120})\*\*/g));
  const lastBold = boldMatches[boldMatches.length - 1]?.[1]?.trim();

  let candidate = lastBold;
  if (!candidate) {
    const lines = trimmed
      .split(/\r?\n+/)
      .map((line) =>
        line
          .replace(/^[\s>#*\-\d.)]+/, "")
          .replace(/`+/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter((line) => line.length >= 6);
    const lastLine = lines[lines.length - 1] ?? trimmed.replace(/\s+/g, " ");
    // Take the latest sentence/clause if the line is long
    const sentences = lastLine
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    candidate = sentences[sentences.length - 1] ?? lastLine;
  }

  const cleaned = candidate.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return undefined;
  }
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractMessageTokens(msg: unknown): number {
  if (!msg || typeof msg !== "object") {
    return 0;
  }
  const usage = (msg as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") {
    return 0;
  }
  const rec = usage as {
    totalTokens?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  if (typeof rec.totalTokens === "number" && Number.isFinite(rec.totalTokens) && rec.totalTokens > 0) {
    return rec.totalTokens;
  }
  const summed =
    (rec.input ?? 0) +
    (rec.output ?? 0) +
    (rec.cacheRead ?? 0) +
    (rec.cacheWrite ?? 0);
  return Number.isFinite(summed) && summed > 0 ? summed : 0;
}

const CHECKPOINT_DECISION_SIGNAL_NAME = "harsi.workflow.checkpoint_decision";
const REFINE_PLAN_TASK_KIND = "harsi.rsi.refine_plan";

function extractCheckpointSignalKey(state: {
  readonly status: string;
  readonly signals?: readonly { readonly signal: string; readonly key: string }[];
}): string | undefined {
  if (state.status !== "sleeping" || !Array.isArray(state.signals)) {
    return undefined;
  }
  const match = state.signals.find(
    (s) => s.signal === CHECKPOINT_DECISION_SIGNAL_NAME && typeof s.key === "string" && s.key.length > 0,
  );
  return match?.key;
}

function mapTaskGraphStatus(state: {
  readonly status: string;
  readonly outcome?: string;
  readonly signals?: readonly { readonly signal: string; readonly key: string }[];
}): HostTaskGraphNode["status"] {
  if (extractCheckpointSignalKey(state)) {
    return "waiting_checkpoint";
  }
  const raw = state.status;
  if (raw === "completing") {
    if (state.outcome === "failed") {
      return "failed";
    }
    if (state.outcome === "aborted") {
      return "stopped";
    }
    return "completed";
  }
  if (
    raw === "pending" ||
    raw === "running" ||
    raw === "waiting_checkpoint" ||
    raw === "completed" ||
    raw === "failed" ||
    raw === "stopped"
  ) {
    return raw;
  }
  if (raw === "paused") {
    return "waiting_checkpoint";
  }
  if (raw === "aborted") {
    return "stopped";
  }
  // Ordinary child-task joins (`waiting`) and timer sleeps (`sleeping` without
  // CheckpointDecisionSignal) are running tasks, not human checkpoints.
  return "running";
}

/**
 * Create a concrete Section 10 `HarsiHostClient` backed by Pi Durable `Harness`,
 * `WorkflowsEngine`, `RolesResolverController`, `SimStore`, `CanaryMonitor`,
 * and `@harsi/providers`/`@harsi/memory`.
 */
export function createHarsiHostClient(
  options: HarsiHostClientOptions,
): HarsiHostClient {
  const piHome = path.resolve(options.piHome);
  const workspaceDir = path.resolve(options.workspaceDir);
  const agentsHome = resolveDefaultAgentsHome(options.agentsHome);
  const harnessDir = path.join(piHome, "harness");
  const ctx = options.context ?? BACKGROUND_CONTEXT;

  let activeConvId: ConversationId =
    options.activeConversationId ?? (1 as ConversationId);
  let activeModel = options.initialModel ?? "default";
  let queuedSeq = 0;
  const queuedSubmissions = new Map<
    string,
    {
      readonly id: string;
      readonly text: string;
      readonly queuedAt: number;
      readonly abort: () => Promise<void>;
    }
  >();
  const activeModelProfile: ModelProfileTier =
    options.initialModelProfile ?? "frontier";
  let activeThinkingLevel: ModelThinkingLevel =
    options.initialThinkingLevel ?? "off";
  const statusSubscribers = new Set<(snap: HostStatusSnapshot) => void>();

  const previewContext = async (
    convId: ConversationId,
  ): Promise<ContextPreviewResult> => {
    const sessionDoc = await options.harness.snapshot(
      RsiSessionHarnessDoc,
      convId,
      ctx,
    );
    const goalDoc = await options.harness.snapshot(GoalDoc, convId, ctx);
    const activeRole = options.roles
      ? await options.roles.getActiveRole(convId)
      : undefined;

    const goalStatus: "idle" | "active" | "completed" | "stopped" =
      goalDoc?.status === "blocked"
        ? "stopped"
        : (goalDoc?.status ?? "idle");

    return computePromptPreview({
      piHome,
      conversationId: convId,
      modelProfile: activeModelProfile,
      ...(activeRole !== undefined ? { roleBody: activeRole.body } : {}),
      ...(sessionDoc?.tier1OverlayNotes !== undefined
        ? { tier1OverlayNotes: sessionDoc.tier1OverlayNotes }
        : {}),
      ...(goalDoc?.activeGoal !== undefined
        ? { activeGoal: goalDoc.activeGoal }
        : {}),
      goalStatus,
    });
  };

  let cachedSandboxMode: "enforced" | "disabled" | null = options.noSandbox
    ? "disabled"
    : null;
  let lastStatusEmitAt = 0;
  let latestTurnContextTokens = 0;
  let modifiedFilesPromise: Promise<readonly HostModifiedFile[]> | undefined;
  let modifiedFilesAt = 0;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  const getModifiedFiles = (): Promise<readonly HostModifiedFile[]> => {
    if (!modifiedFilesPromise || Date.now() - modifiedFilesAt >= 2000) {
      modifiedFilesAt = Date.now();
      modifiedFilesPromise = collectModifiedFiles(workspaceDir);
    }
    return modifiedFilesPromise;
  };

  const buildStatusSnapshot = async (): Promise<HostStatusSnapshot> => {
    const sessionDoc = await options.harness.snapshot(
      RsiSessionHarnessDoc,
      activeConvId,
      ctx,
    );
    const activeRole = options.roles
      ? await options.roles.getActiveRole(activeConvId)
      : undefined;
    const usage = await options.harness.usage(ctx);
    const harnessSha = normalizeHarnessSha(
      sessionDoc?.activeCommitSha ?? (await readHeadSha(harnessDir)),
    );
    if (cachedSandboxMode === null) {
      cachedSandboxMode =
        (await detectSandboxBackend()) === "none" ? "disabled" : "enforced";
    }
    const sandboxMode: "enforced" | "disabled" = cachedSandboxMode;
    const preview = await previewContext(activeConvId);
    const contextTokens =
      latestTurnContextTokens > 0
        ? latestTurnContextTokens
        : preview.totalTokens;

    return {
      role: activeRole?.name ?? "developer",
      model: activeModel,
      modelProfile: activeModelProfile,
      thinkingLevel: activeThinkingLevel,
      harnessSha,
      sessionOverlayCount: sessionDoc?.tier1OverlayNotes.length ?? 0,
      sandboxMode,
      rsiPaused: options.canary.isRsiPaused(),
      usageUsd: sumUsageUsd(usage),
      contextTokens,
      diagnostics: options.canary.isRsiPaused() ? ["RSI paused"] : [],
      modifiedFiles: await getModifiedFiles(),
      queuedPromptCount: queuedSubmissions.size,
    };
  };

  const emitStatus = async (): Promise<void> => {
    if (statusSubscribers.size === 0) {
      return;
    }
    const snap = await buildStatusSnapshot();
    for (const listener of statusSubscribers) {
      listener(snap);
    }
  };

  const watchConversation = (
    convId: ConversationId,
    onUpdate: (update: HostConversationUpdate) => void,
  ): WatchHandle<HostConversationUpdate> => {
    activeConvId = convId;
    const initial: HostConversationUpdate = {
      conversationId: convId,
      entries: [],
      nestedTools: [],
    };

    let stopped = false;
    let underlying: WatchHandle<unknown> | null = null;
    const watch = new Watch<HostConversationUpdate>(
      initial,
      () => {
        stopped = true;
        if (underlying) {
          void underlying.stop();
          underlying = null;
        }
      },
      () => undefined,
    );

    watch.start(async (call) => {
      if (call.kind === "value") {
        onUpdate(call.value);
      }
    });

    void (async () => {
      const conv = await options.harness.conversation(convId, ctx);
      if (!conv || stopped) {
        return;
      }
      const rawWatch = await conv.watch(ctx);
      if (stopped) {
        await rawWatch.stop();
        return;
      }
      underlying = rawWatch as WatchHandle<unknown>;
      rawWatch.start(async (call, callCtx) => {
        if (stopped || call.kind !== "value") {
          return;
        }
        const view = call.value as ConversationView | undefined;
        const live = view?.docs?.[LiveDoc.definition.kind] as
          | LiveState
          | undefined;
        const page = await conv.entries({ order: "descending" }, 250, undefined, callCtx);
        const orderedEntries = [...page.items].reverse();

        let streamingText = "";
        let rawThinking = "";
        const genMsg = live?.generation?.message;
        if (genMsg && Array.isArray(genMsg.content)) {
          for (const part of genMsg.content) {
            if (!part || typeof part !== "object") {
              continue;
            }
            if (part.type === "text" && typeof part.text === "string") {
              streamingText += part.text;
            } else if (
              part.type === "thinking" &&
              typeof (part as { thinking?: unknown }).thinking === "string" &&
              !(part as { redacted?: unknown }).redacted
            ) {
              rawThinking += `${(part as { thinking: string }).thinking}\n`;
            }
          }
        }
        const thinkingSummary = summarizeThinkingText(rawThinking);

        const nestedTools: HostConversationUpdate["nestedTools"] = (
          live?.nestedTools ?? []
        ).map((slot) => ({
          callId: slot.callId,
          name: slot.name,
          status: slot.summary?.isError ? "error" : slot.status,
        }));

        let observedTokens = extractMessageTokens(genMsg);
        if (observedTokens === 0) {
          for (let i = orderedEntries.length - 1; i >= 0 && observedTokens === 0; i -= 1) {
            const msgs = orderedEntries[i]?.model;
            if (!Array.isArray(msgs)) {
              continue;
            }
            for (let j = msgs.length - 1; j >= 0; j -= 1) {
              const msgTokens = extractMessageTokens(msgs[j]);
              if (msgTokens > 0) {
                observedTokens = msgTokens;
                break;
              }
            }
          }
        }
        if (convId === activeConvId) {
          latestTurnContextTokens = observedTokens;
        }

        const isWorking =
          live?.run !== undefined ||
          live?.generation !== undefined ||
          (live?.tools?.length ?? 0) > 0 ||
          nestedTools.some((slot) => slot.status === "running");

        const turnError =
          live?.runFailure !== undefined
            ? live.runFailure.detail
              ? `${live.runFailure.reason}: ${live.runFailure.detail}`
              : live.runFailure.reason
            : live?.compactionFailure?.error ??
              (typeof genMsg?.errorMessage === "string" && genMsg.errorMessage.length > 0
                ? genMsg.errorMessage
                : undefined);

        const update: HostConversationUpdate = {
          conversationId: convId,
          entries: orderedEntries.map((entry) => ({
            id: entry.id,
            ...(entry.model?.[0] !== undefined ? { message: entry.model[0] } : {}),
          })),
          ...(streamingText.length > 0 ? { streamingText } : {}),
          ...(isWorking && thinkingSummary !== undefined ? { thinkingSummary } : {}),
          ...(turnError !== undefined ? { turnError } : {}),
          isWorking,
          nestedTools,
        };
        watch.advance(
          { kind: "value", value: update, ops: [], retired: false },
          callCtx,
        );
        const now = Date.now();
        if (now - lastStatusEmitAt >= 250 || !isWorking) {
          lastStatusEmitAt = now;
          void emitStatus().catch(() => undefined);
        }
      });
    })();

    return watch;
  };

  const watchTaskGraph = (
    onUpdate: (graph: HostTaskGraphSnapshot) => void,
  ): WatchHandle<HostTaskGraphSnapshot> => {
    const buildSubagentNodes = (): HostTaskGraphNode[] => {
      const records = options.workflows?.listSubagents?.() ?? [];
      return records.map((sub) => ({
        id: sub.agentId,
        kind: "subagent" as const,
        label: `${sub.role} (${sub.agentId})`,
        status: sub.status,
        startedAt: sub.createdAt,
        ...(sub.status === "completed" ||
        sub.status === "failed" ||
        sub.status === "stopped"
          ? { finishedAt: sub.updatedAt }
          : {}),
        metadata: {
          agentId: sub.agentId,
          role: sub.role,
          ...(sub.model !== undefined ? { model: sub.model } : {}),
          workspace: sub.workspace,
          prompt: sub.prompt,
          ...(sub.convId !== undefined ? { convId: sub.convId } : {}),
          ...(sub.error !== undefined ? { error: sub.error } : {}),
          ...(sub.output !== undefined ? { output: sub.output } : {}),
        },
      }));
    };

    const initial: HostTaskGraphSnapshot = { nodes: buildSubagentNodes() };
    let stopped = false;
    let rawWatch: WatchHandle<unknown> | null = null;
    let unsubSubagents: (() => void) | null = null;
    let lastTaskNodes: HostTaskGraphNode[] = [];

    const watch = new Watch<HostTaskGraphSnapshot>(
      initial,
      () => {
        stopped = true;
        if (unsubSubagents) {
          unsubSubagents();
          unsubSubagents = null;
        }
        if (rawWatch) {
          void rawWatch.stop();
          rawWatch = null;
        }
      },
      () => undefined,
    );

    const emitMerged = (emitCtx: Context): void => {
      if (stopped) {
        return;
      }
      const subNodes = buildSubagentNodes();
      const seenIds = new Set(lastTaskNodes.map((n) => n.id));
      const nodes: HostTaskGraphNode[] = [
        ...lastTaskNodes,
        ...subNodes.filter((n) => !seenIds.has(n.id)),
      ];
      watch.advance(
        { kind: "value", value: { nodes }, ops: [], retired: false },
        emitCtx,
      );
    };

    watch.start(async (call) => {
      if (call.kind === "value") {
        onUpdate(call.value);
      }
    });

    if (options.workflows?.subscribeSubagents) {
      unsubSubagents = options.workflows.subscribeSubagents(() => {
        emitMerged(ctx);
      });
    }
    if (initial.nodes.length > 0) {
      emitMerged(ctx);
    }

    void (async () => {
      const graphWatch = await options.harness.watchTaskGraph(ctx);
      if (stopped) {
        await graphWatch.stop();
        return;
      }
      rawWatch = graphWatch as WatchHandle<unknown>;
      const liveRefineTasks = new Map<
        string,
        { readonly label: string; readonly startedAt: number }
      >();
      const settledRefineNodes = new Map<string, HostTaskGraphNode>();
      const taskStartedAt = new Map<string, number>();

      const resolveCheckpointMetadata = (
        stepKey: string,
        taskId?: string,
      ): { readonly runId: string; readonly stepKey: string; readonly label?: string } => {
        try {
          const journal = options.workflows?.journal;
          const runs = journal ? journal.listRuns() : [];
          const findMatchingStep = (runId: string) => {
            const steps = journal!.listSteps(runId);
            return (
              steps.find(
                (s) =>
                  s.status !== "completed" &&
                  (s.stepKey === stepKey ||
                    s.stepKey === `checkpoint:${stepKey}` ||
                    `checkpoint:${s.stepKey}` === stepKey),
              ) ??
              steps.find(
                (s) =>
                  s.stepKey === stepKey ||
                  s.stepKey === `checkpoint:${stepKey}` ||
                  `checkpoint:${s.stepKey}` === stepKey,
              )
            );
          };

          // 1. Exact workflow task ID match first (disambiguates repeated checkpoint names)
          const exactRun = taskId
            ? runs.find((run) => run.taskId !== null && String(run.taskId) === taskId)
            : undefined;
          const orderedRuns = exactRun
            ? [exactRun, ...runs.filter((r) => r.runId !== exactRun.runId)]
            : [...runs].sort((a, b) => {
                const aWait = a.status === "waiting_checkpoint" ? 1 : 0;
                const bWait = b.status === "waiting_checkpoint" ? 1 : 0;
                if (aWait !== bWait) return bWait - aWait;
                return b.updatedAt - a.updatedAt;
              });

          for (const run of orderedRuns) {
            const matched = findMatchingStep(run.runId);
            if (matched) {
              const displayName = stepKey.startsWith("checkpoint:")
                ? stepKey.slice("checkpoint:".length)
                : stepKey;
              return {
                runId: run.runId,
                stepKey: matched.stepKey,
                label: displayName,
              };
            }
          }
        } catch {
          // Fall back to raw signal key if journal lookup fails
        }
        const colonIdx = stepKey.indexOf(":");
        if (colonIdx > 0 && !stepKey.startsWith("checkpoint:")) {
          return {
            runId: stepKey.slice(0, colonIdx),
            stepKey: stepKey.slice(colonIdx + 1),
          };
        }
        return {
          runId: stepKey,
          stepKey,
        };
      };

      graphWatch.start(async (call, callCtx) => {
        if (stopped || call.kind !== "value") {
          return;
        }
        const now = Date.now();
        const activeIds = new Set<string>();
        const nodes: HostTaskGraphNode[] = [];

        for (const taskRec of Object.values(call.value.tasks)) {
          // Skip internal Pi Durable / REPL housekeeping tasks (e.g. pi.generation,
          // pi.tool, pi.conversation, pi.compaction, harsi.repl.auto_compact_check)
          // so the main conversation's own generation never masquerades as a subagent.
          if (
            taskRec.kind.startsWith("pi.") ||
            taskRec.kind.startsWith("harsi.repl.")
          ) {
            continue;
          }

          const id = String(taskRec.id);
          activeIds.add(id);
          const startedAt = taskStartedAt.get(id) ?? now;
          if (!taskStartedAt.has(id)) {
            taskStartedAt.set(id, startedAt);
          }
          const checkpointKey = extractCheckpointSignalKey(taskRec.state);
          const status = mapTaskGraphStatus(taskRec.state);

          if (taskRec.kind === REFINE_PLAN_TASK_KIND) {
            if (status === "completed" || status === "failed" || status === "stopped") {
              const prev = liveRefineTasks.get(id);
              settledRefineNodes.set(id, {
                id,
                kind: "workflow",
                label: taskRec.kind,
                status,
                startedAt: prev?.startedAt ?? startedAt,
              });
              liveRefineTasks.delete(id);
            } else if (!liveRefineTasks.has(id)) {
              liveRefineTasks.set(id, { label: taskRec.kind, startedAt });
            }
          }

          if (checkpointKey) {
            const cpMeta = resolveCheckpointMetadata(checkpointKey, id);
            nodes.push({
              id,
              kind: "checkpoint",
              label: cpMeta.label ?? taskRec.kind,
              status: "waiting_checkpoint",
              startedAt,
              metadata: {
                runId: cpMeta.runId,
                stepKey: cpMeta.stepKey,
                checkpointKey,
                taskKind: taskRec.kind,
              },
            });
          } else {
            const kind: HostTaskGraphNode["kind"] =
              taskRec.kind.includes("workflow") || taskRec.kind === REFINE_PLAN_TASK_KIND
                ? "workflow"
                : "subagent";
            nodes.push({
              id,
              kind,
              label: taskRec.kind,
              status,
              startedAt,
            });
          }
        }

        // Detect refine tasks that settled and disappeared from the live graph.
        for (const [id, meta] of [...liveRefineTasks.entries()]) {
          if (activeIds.has(id)) {
            continue;
          }
          liveRefineTasks.delete(id);
          if (!settledRefineNodes.has(id)) {
            let terminalStatus: HostTaskGraphNode["status"] = "completed";
            const metadata: Record<string, unknown> = {};
            try {
              const taskRecord = await options.harness.getTask(
                Number(id) as Parameters<typeof options.harness.getTask>[0],
                callCtx,
              );
              const state = taskRecord?.state as
                | {
                    readonly status?: string;
                    readonly outcome?: {
                      readonly status?: string;
                      readonly error?: unknown;
                      readonly value?: unknown;
                    };
                  }
                | undefined;
              const outcome = state?.outcome;
              if (outcome?.status === "failed") {
                terminalStatus = "failed";
                const err = outcome.error;
                const msg =
                  err instanceof Error
                    ? err.message
                    : typeof err === "string"
                      ? err
                      : typeof err === "object" &&
                          err !== null &&
                          typeof (err as { message?: unknown }).message === "string"
                        ? (err as { message: string }).message
                        : undefined;
                if (msg) {
                  metadata.error = msg;
                }
              } else if (outcome?.status === "aborted") {
                terminalStatus = "stopped";
              } else if (
                outcome?.status === "completed" &&
                typeof outcome.value === "object" &&
                outcome.value !== null
              ) {
                const val = outcome.value as Record<string, unknown>;
                if (typeof val.applied === "boolean") {
                  metadata.applied = val.applied;
                }
                if (typeof val.overlayKey === "string") {
                  metadata.overlayKey = val.overlayKey;
                }
                if (typeof val.rejectedReason === "string") {
                  metadata.rejectedReason = val.rejectedReason;
                }
              }
            } catch {
              // Keep default completed status if getTask is unavailable
            }
            settledRefineNodes.set(id, {
              id,
              kind: "workflow",
              label: meta.label,
              status: terminalStatus,
              startedAt: meta.startedAt,
              ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            });
          }
        }

        // Retain at most 20 recent settled refine nodes so the snapshot stays bounded.
        while (settledRefineNodes.size > 20) {
          const oldest = settledRefineNodes.keys().next().value;
          if (oldest === undefined) {
            break;
          }
          settledRefineNodes.delete(oldest);
        }

        for (const settledNode of settledRefineNodes.values()) {
          if (!activeIds.has(settledNode.id)) {
            nodes.push(settledNode);
          }
        }

        lastTaskNodes = nodes;
        emitMerged(callCtx);
      });
    })();

    return watch;
  };

  const watchStatus = (
    onUpdate: (status: HostStatusSnapshot) => void,
  ): WatchHandle<HostStatusSnapshot> => {
    const initial: HostStatusSnapshot = {
      role: "developer",
      model: activeModel,
      modelProfile: activeModelProfile,
      harnessSha: options.initialHarnessSha
        ? normalizeHarnessSha(options.initialHarnessSha)
        : readHeadShaSync(harnessDir),
      sessionOverlayCount: 0,
      sandboxMode: options.noSandbox ? "disabled" : "enforced",
      rsiPaused: options.canary.isRsiPaused(),
      usageUsd: 0,
      contextTokens: 0,
      diagnostics: [],
    };

    let stopped = false;
    const listener = (snap: HostStatusSnapshot): void => {
      if (stopped) {
        return;
      }
      watch.advance(
        { kind: "value", value: snap, ops: [], retired: false },
        ctx,
      );
    };

    const watch = new Watch<HostStatusSnapshot>(
      initial,
      () => {
        stopped = true;
        statusSubscribers.delete(listener);
        if (statusSubscribers.size === 0 && statusTimer) {
          clearInterval(statusTimer);
          statusTimer = undefined;
        }
      },
      () => undefined,
    );

    watch.start(async (call) => {
      if (call.kind === "value") {
        onUpdate(call.value);
      }
    });

    statusSubscribers.add(listener);
    statusTimer ??= setInterval(() => { void emitStatus().catch(() => undefined); }, 2000);
    statusTimer.unref();
    void emitStatus().catch(() => undefined);
    return watch;
  };

  const recentShellEscapes: ShellEscapeResult[] = [];
  const runShellEscape = async (command: string): Promise<ShellEscapeResult> => {
    const started = Date.now();
    const role = options.roles ? await options.roles.getActiveRole(activeConvId) : undefined;
    const guard = guardToolCommand({ command, workspaceDir, piHome, ...(role ? { role: role.name } : {}) });
    const scan = scanContent(command);
    if (!guard.allowed || !scan.clean) {
      return { command, output: "", exitCode: 126, durationMs: Date.now() - started,
        blockedReason: guard.reason ?? scan.findings.map((finding) => finding.message).join(", ") };
    }

    const result = await new Promise<ShellEscapeResult>((resolve) => {
      const child = spawn("/bin/sh", ["-c", command], { cwd: workspaceDir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      let timedOut = false;
      let spawnError = "";
      const collect = (chunk: Buffer): void => {
        const remaining = 32 * 1024 - size;
        if (chunk.length > remaining) truncated = true;
        if (remaining > 0) {
          const part = chunk.subarray(0, remaining);
          chunks.push(part);
          size += part.length;
        }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", (error) => { spawnError = error.message; });
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        }
      }, 30_000);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const output = Buffer.concat(chunks).toString("utf8");
        resolve({ command, output: [output, spawnError, timedOut ? "Command timed out after 30s" : ""].filter(Boolean).join("\n"),
          exitCode: timedOut ? 124 : (code ?? (signal ? 128 : 127)), durationMs: Date.now() - started,
          ...(truncated ? { truncated: true } : {}) });
      });
    });
    recentShellEscapes.push(result);
    if (recentShellEscapes.length > 3) recentShellEscapes.shift();
    return result;
  };

  const submitPrompt = async (
    rawInput: string,
    submitOptions?: SubmitPromptOptions,
  ): Promise<void> => {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return;
    }

    if (trimmed === "/rsi pause") {
      await setRsiPaused(true);
      return;
    }
    if (trimmed === "/rsi resume") {
      await setRsiPaused(false);
      return;
    }
    if (trimmed === "/harness undo") {
      await undoLastHarnessEdit(true);
      return;
    }
    if (trimmed.startsWith("/role ")) {
      await switchRole(trimmed.slice("/role ".length).trim());
      return;
    }
    if (trimmed.startsWith("/model ")) {
      await switchModel(trimmed.slice("/model ".length).trim());
      return;
    }
    if (trimmed.startsWith("/reasoning ")) {
      const rawLevel = trimmed.slice("/reasoning ".length).trim().toLowerCase();
      const normalized = rawLevel === "none" ? "off" : rawLevel;
      if ((MODEL_THINKING_LEVELS as readonly string[]).includes(normalized)) {
        await setThinkingLevel(normalized as ModelThinkingLevel);
      }
      return;
    }

    const parsedAuto = parseAutonomousSlashCommand(trimmed);
    if (parsedAuto) {
      if (parsedAuto.kind === "goal_set" || parsedAuto.kind === "goal_clear") {
        const conv = await options.harness.conversation(activeConvId, ctx);
        if (conv) {
          await conv.commit(async (tx) => {
            const doc = await tx.doc(GoalDoc, activeConvId);
            if (parsedAuto.kind === "goal_set") {
              doc.activeGoal = parsedAuto.goal;
              doc.status = "active";
            } else {
              doc.activeGoal = null;
              doc.status = "idle";
            }
            doc.updatedAt = Date.now();
            return undefined;
          }, ctx);
        }
      }
      if (options.onAutonomousCommand) {
        await options.onAutonomousCommand(parsedAuto);
      }
      await emitStatus();
      return;
    }

    const mode = submitOptions?.mode ?? "auto";
    if (mode === "steer") {
      await steerActiveRun(trimmed);
      return;
    }
    if (mode === "queue") {
      await queuePrompt(trimmed);
      return;
    }

    const conv = await options.harness.conversation(activeConvId, ctx);
    if (!conv) {
      throw new Error(`Active conversation '${String(activeConvId)}' not found`);
    }
    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: trimmed }],
        whenBusy: "followUp",
      },
      ctx,
    );
    await emitStatus();
  };

  const steerActiveRun = async (message: string): Promise<void> => {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("Steer message cannot be empty.");
    }
    const conv = await options.harness.conversation(activeConvId, ctx);
    if (!conv) {
      throw new Error(`Active conversation '${String(activeConvId)}' not found`);
    }
    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: trimmed }],
        whenBusy: "steer",
      },
      ctx,
    );
    await emitStatus();
  };

  const queuePrompt = async (
    message: string,
  ): Promise<{ readonly id: string; readonly position: number }> => {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("Queued prompt cannot be empty.");
    }
    const conv = await options.harness.conversation(activeConvId, ctx);
    if (!conv) {
      throw new Error(`Active conversation '${String(activeConvId)}' not found`);
    }
    const submission = await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: trimmed }],
        whenBusy: "followUp",
        onAbort: "withdraw",
      },
      ctx,
    );
    queuedSeq += 1;
    const id = `q_${queuedSeq}`;
    queuedSubmissions.set(id, {
      id,
      text: trimmed,
      queuedAt: Date.now(),
      abort: async () => {
        await submission.abort(ctx).catch(() => undefined);
      },
    });
    const position = queuedSubmissions.size;
    // Automatically prune from the pending queue once the submission settles
    void submission
      .wait(ctx)
      .catch(() => undefined)
      .finally(() => {
        if (queuedSubmissions.delete(id)) {
          void emitStatus().catch(() => undefined);
        }
      });
    await emitStatus();
    return { id, position };
  };

  const listQueuedPrompts = (): readonly QueuedPromptSummary[] => {
    return [...queuedSubmissions.values()].map(({ id, text, queuedAt }) => ({
      id,
      text,
      queuedAt,
    }));
  };

  const clearQueuedPrompts = async (): Promise<number> => {
    const pending = [...queuedSubmissions.values()];
    queuedSubmissions.clear();
    await Promise.all(pending.map((item) => item.abort()));
    await emitStatus();
    return pending.length;
  };

  const listSessions = async (): Promise<readonly HostSessionSummary[]> => {
    const ids = await options.listSessionIds?.() ?? [activeConvId];
    return Promise.all(ids.map(async (id) => {
      const conv = await options.harness.conversation(id, ctx);
      const messages = [];
      if (conv) {
        let cursor: Awaited<ReturnType<typeof conv.entries>>["next"] | undefined;
        do {
          const page = await conv.entries({ order: "ascending" }, 500, cursor, ctx);
          messages.push(...page.items.flatMap((entry) => entry.model ?? []));
          cursor = page.next;
        } while (cursor);
      }
      const first = messages.find((message) => message.role === "user");
      const content = first?.content;
      const preview = typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((part) => part.type === "text").map((part) => "text" in part ? part.text : "").join(" ") : "";
      return { id, active: id === activeConvId, messageCount: messages.length, preview: preview.replace(/\s+/g, " ").trim() };
    }));
  };

  const switchSession = async (conversationId: ConversationId) => {
    const ids = await options.listSessionIds?.();
    const conv = await options.harness.conversation(conversationId, ctx);
    if (!conv || (ids && !ids.includes(conversationId))) throw new Error(`Session '${String(conversationId)}' not found`);
    const agent = await conv.agent(ctx);
    if (agent.model) await options.onSwitchModel?.(`${agent.model.provider}/${agent.model.modelId}`);
    await options.roles?.getActiveRole(conversationId);
    await options.onActiveConversationChanged?.(conversationId);
    activeConvId = conversationId;
    activeModel = agent.model ? `${agent.model.provider}/${agent.model.modelId}` : activeModel;
    activeThinkingLevel = agent.thinkingLevel;
    latestTurnContextTokens = 0;
    await emitStatus();
    return { conversationId };
  };

  const createNewSession = async () => {
    const current = await options.harness.conversation(activeConvId, ctx);
    if (!current) throw new Error(`Active conversation '${String(activeConvId)}' not found`);
    const agent = await current.agent(ctx);
    const role = await options.roles?.getActiveRole(activeConvId);
    const state = await options.harness.snapshot(AgentDoc, activeConvId, ctx);
    const available = agent.extensions.flatMap((extension) => extension.tools ?? []);
    const resolveTools = (names: readonly string[]) => names.flatMap((name) => {
      const tool = available.find((item) => item.name === name);
      return tool ? [tool] : [];
    });
    const filter = state?.modelTools;
    const modelTools = Array.isArray(filter) ? resolveTools(filter) : filter && {
      ...(filter.add ? { add: resolveTools(filter.add) } : {}),
      ...(filter.remove ? { remove: resolveTools(filter.remove) } : {}),
    };
    const created = await options.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { ...(agent.model ? { model: agent.model } : {}), ...(agent.cwd ? { cwd: agent.cwd } : {}), ...(modelTools ? { modelTools } : {}), thinkingLevel: agent.thinkingLevel },
    }, ctx);
    if (role) await options.roles?.setActiveRole(created.id, role.name);
    return switchSession(created.id);
  };

  const undoLastTurn = async () => {
    const conv = await options.harness.conversation(activeConvId, ctx);
    if (!conv) throw new Error(`Active conversation '${String(activeConvId)}' not found`);
    let cursor: Awaited<ReturnType<typeof conv.entries>>["next"] | undefined;
    let previous: Awaited<ReturnType<typeof conv.entries>>["items"][number] | undefined;
    let boundary: typeof previous;
    let prompt: string | undefined;
    do {
      const page = await conv.entries({ order: "ascending" }, 500, cursor, ctx);
      for (const entry of page.items) {
        const user = entry.model?.find((message) => message.role === "user");
        if (user) {
          boundary = previous;
          prompt = typeof user.content === "string" ? user.content : user.content.filter((part) => part.type === "text").map((part) => part.text).join("");
        }
        previous = entry;
      }
      cursor = page.next;
    } while (cursor);
    if (prompt === undefined) return null;
    if (!boundary) {
      const created = await createNewSession();
      return { conversationId: String(created.conversationId), restoredPrompt: prompt };
    }
    const currentAgent = await conv.agent(ctx);
    const role = await options.roles?.getActiveRole(activeConvId);
    const forked = await conv.fork(boundary.id, { ownership: { kind: "ownerless" } }, ctx);
    await forked.configure(
      {
        ...(currentAgent.model ? { model: currentAgent.model } : {}),
        thinkingLevel: currentAgent.thinkingLevel,
      },
      ctx,
    );
    if (role) await options.roles?.setActiveRole(forked.id, role.name);
    await switchSession(forked.id);
    return { conversationId: String(forked.id), restoredPrompt: prompt, forkedFromEntryId: Number(boundary.id) };
  };

  const abortActiveRun = async (): Promise<void> => {
    const conv = await options.harness.conversation(activeConvId, ctx);
    if (conv) {
      await conv.abort(ctx);
    }
    await emitStatus();
  };

  const switchModel = async (id: string): Promise<void> => {
    activeModel = id;
    if (options.onSwitchModel) {
      await options.onSwitchModel(id);
    }
    const conv = await options.harness.conversation(activeConvId, ctx);
    if (conv) {
      const slash = id.indexOf("/");
      if (slash > 0 && slash < id.length - 1) {
        await conv.configure(
          {
            model: {
              provider: id.slice(0, slash),
              modelId: id.slice(slash + 1),
            },
          },
          ctx,
        );
      }
    }
    await emitStatus();
  };

  const switchRole = async (name: string): Promise<void> => {
    if (options.roles) {
      await options.roles.setActiveRole(activeConvId, name);
    }
    await emitStatus();
  };

  const setThinkingLevel = async (level: ModelThinkingLevel): Promise<void> => {
    if (!(MODEL_THINKING_LEVELS as readonly string[]).includes(level)) {
      throw new Error(
        `Invalid reasoning level '${String(level)}'. Expected one of: ${MODEL_THINKING_LEVELS.join(", ")}`,
      );
    }
    activeThinkingLevel = level;
    const conv = await options.harness.conversation(activeConvId, ctx);
    if (conv) {
      await conv.configure({ thinkingLevel: level }, ctx);
    }
    await emitStatus();
  };

  const resolveCheckpoint = async (
    runId: string,
    stepKey: string,
    decision: "approve" | "reject" | "edit",
    resolveOptions?: {
      readonly editedPayload?: unknown;
      readonly reason?: string;
    },
  ): Promise<void> => {
    if (!options.workflows) {
      throw new Error("WorkflowsEngine is not attached to HostClient");
    }
    await options.workflows.resolveCheckpoint(runId, stepKey, {
      decision,
      ...(resolveOptions?.editedPayload !== undefined
        ? { editedPayload: resolveOptions.editedPayload }
        : {}),
      ...(resolveOptions?.reason !== undefined
        ? { reason: resolveOptions.reason }
        : {}),
    });
    await emitStatus();
  };

  const resolveSubagentConvId = (id: string): ConversationId | undefined => {
    const managed = options.workflows?.getSubagent?.(id);
    if (managed?.convId !== undefined) {
      return Number(managed.convId) as ConversationId;
    }
    const parsed = Number(id);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed as ConversationId;
    }
    return undefined;
  };

  const steerSubagent = async (id: string, msg: string): Promise<void> => {
    const convId = resolveSubagentConvId(id);
    const conv = convId !== undefined ? await options.harness.conversation(convId, ctx) : null;
    if (!conv) {
      throw new Error(`Subagent conversation '${id}' not found`);
    }
    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: msg }],
        whenBusy: "steer",
      },
      ctx,
    );
  };

  const stopSubagent = async (id: string): Promise<void> => {
    const convId = resolveSubagentConvId(id);
    const conv = convId !== undefined ? await options.harness.conversation(convId, ctx) : null;
    if (conv) {
      await conv.abort(ctx);
    }
  };

  const retrySubagent = async (id: string): Promise<void> => {
    const convId = resolveSubagentConvId(id);
    const conv = convId !== undefined ? await options.harness.conversation(convId, ctx) : null;
    if (!conv) {
      throw new Error(`Subagent conversation '${id}' not found`);
    }
    await conv.submit(
      {
        type: "input",
        content: [{ type: "text", text: "Retry previous step." }],
        whenBusy: "followUp",
      },
      ctx,
    );
  };

  const getHarnessDiff = async (): Promise<string> => {
    return options.canary.getHarnessDiff();
  };

  const undoLastHarnessEdit = async (logToSim: boolean): Promise<void> => {
    await options.canary.undoLastHarnessEdit(logToSim);
    await emitStatus();
  };

  const setRsiPaused = async (paused: boolean): Promise<void> => {
    options.canary.setRsiPaused(paused);
    await emitStatus();
  };

  const listSimRecords = async (
    rootCauseId?: string,
  ): Promise<readonly SimRecordSummary[]> => {
    const records = await options.simStore.listRecords(
      rootCauseId !== undefined ? { rootCauseId } : undefined,
    );
    return records.map((rec) => options.simStore.toSummary(rec));
  };

  const getAutocompleteIndex = async (): Promise<AutocompleteIndex> => {
    const [catalog, disabled] = await Promise.all([
      listSkillsFromDisk(piHome, workspaceDir, agentsHome),
      readDisabledSkillsSet(piHome),
    ]);
    const skills = catalog.filter((s) => !disabled.has(s.slug));
    const roles = options.roles
      ? (await options.roles.listRoles()).map((r) => r.name)
      : ["scout", "researcher", "oracle", "developer", "reviewer"];
    const workflows = ["rsiOptimize"];
    const workspaceFiles = await listRelativeFilesBounded(workspaceDir, 128);
    const engramTopics = options.engramTopics
      ? await options.engramTopics()
      : [];

    return {
      commands: defaultAutocompleteCommands(),
      workflows,
      skills: skills.map((s) => s.slug),
      roles,
      workspaceFiles,
      engramTopics,
    };
  };

  const manageCustomProviders = async (
    command: CustomProviderCommand,
  ): Promise<Readonly<Record<string, unknown>>> => {
    if (command.action === "list") {
      const cfg = await readCustomProvidersConfig(piHome);
      const authMap = await readCustomProvidersAuth(piHome);
      const syncState = await readCustomProviderSyncFile(piHome);
      const hasSecretBySlug: Record<string, boolean> = {};
      for (const provider of cfg.providers) {
        const providerId = toCustomProviderId(provider.slug);
        const secret = authMap[providerId];
        hasSecretBySlug[provider.slug] = Boolean(secret?.apiKey);
      }
      return {
        providers: cfg.providers.map((p) => p.slug),
        config: cfg,
        hasSecretBySlug,
        syncState,
      };
    }
    if (command.action === "remove") {
      if (!command.slug) {
        throw new Error("manageCustomProviders remove requires slug");
      }
      await removeCustomProvider(piHome, command.slug);
      await options.onCustomProvidersUpdated?.();
      const cfg = await readCustomProvidersConfig(piHome);
      return { ok: true, removed: command.slug, providers: cfg.providers.map((p) => p.slug) };
    }
    if (command.action === "upsert") {
      if (!command.slug || !command.payload) {
        throw new Error("manageCustomProviders upsert requires slug and payload");
      }
      const providerCfg = toTypedCustomProviderConfig(command.slug, command.payload);
      const rawApiKey =
        typeof command.payload.apiKey === "string" && command.payload.apiKey.length > 0
          ? command.payload.apiKey
          : undefined;
      const secret: CustomProviderSecret | undefined = rawApiKey
        ? { apiKey: rawApiKey }
        : undefined;
      const saved = await upsertCustomProvider(piHome, providerCfg, secret);
      await options.onCustomProvidersUpdated?.();
      return { ok: true, slug: saved.slug, provider: saved };
    }
    if (command.action === "discover") {
      if (!command.slug) {
        throw new Error("manageCustomProviders discover requires slug");
      }
      const models = await discoverCustomProviderModels(piHome, command.slug);
      await options.onCustomProvidersUpdated?.();
      return {
        ok: true,
        slug: command.slug,
        models,
        count: models.length,
      };
    }
    if (command.action === "test") {
      if (!command.slug) {
        throw new Error("manageCustomProviders test requires slug");
      }
      try {
        const models = await discoverCustomProviderModels(piHome, command.slug);
        return {
          ok: true,
          slug: command.slug,
          reachable: true,
          modelCount: models.length,
        };
      } catch (error) {
        return {
          ok: false,
          slug: command.slug,
          reachable: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const syncRes = await syncModelsDevMetadata(piHome);
    await options.onCustomProvidersUpdated?.();
    return {
      ok: !syncRes.offline,
      offline: syncRes.offline,
      synced: Object.keys(syncRes.providers).length,
      ...(syncRes.warning ? { warning: syncRes.warning } : {}),
    };
  };

  const manageSkills = async (
    command: SkillManagementCommand,
  ): Promise<Readonly<Record<string, unknown>>> => {
    const catalog = await listSkillsFromDisk(piHome, workspaceDir, agentsHome);
    const disabled = await readDisabledSkillsSet(piHome);
    if (command.action === "list") {
      return {
        skills: catalog.map((s) => ({
          slug: s.slug,
          name: s.name,
          description: s.description,
          path: s.filePath,
          filePath: s.filePath,
          source: s.source,
          enabled: !disabled.has(s.slug),
          trusted: s.trusted,
        })),
      };
    }
    if (command.action === "inspect" || command.action === "preview") {
      const found = catalog.find((s) => s.slug === command.slug);
      if (!found) {
        return { found: false, slug: command.slug ?? null };
      }
      const content = await readFile(found.filePath, "utf8");
      return {
        found: true,
        slug: found.slug,
        name: found.name,
        description: found.description,
        content,
        path: found.filePath,
        filePath: found.filePath,
        source: found.source,
        enabled: !disabled.has(found.slug),
        trusted: found.trusted,
      };
    }
    if (command.action === "install" || command.action === "create") {
      const slug = command.slug ?? String(command.payload?.slug ?? "");
      const title = String(command.payload?.title ?? slug);
      const description =
        typeof command.payload?.description === "string"
          ? command.payload.description
          : undefined;
      const content =
        command.source ??
        (typeof command.payload?.content === "string"
          ? command.payload.content
          : "");
      if (!slug || !content) {
        throw new Error(`manageSkills ${command.action} requires slug and content`);
      }
      const res = await synthesizeSkill({
        piHome,
        slug,
        title,
        ...(description ? { description } : {}),
        content,
      });
      return { ok: res.written, ...res };
    }
    if (command.action === "toggle") {
      if (!command.slug) {
        throw new Error("manageSkills toggle requires slug");
      }
      const nextEnabled =
        command.enabled !== undefined
          ? command.enabled
          : disabled.has(command.slug);
      if (nextEnabled) {
        disabled.delete(command.slug);
      } else {
        disabled.add(command.slug);
      }
      await writeDisabledSkillsSet(piHome, disabled);
      return { ok: true, slug: command.slug, enabled: nextEnabled };
    }
    if (command.action === "remove") {
      if (!command.slug) {
        throw new Error("manageSkills remove requires slug");
      }
      if (!/^[a-zA-Z0-9._-]+$/.test(command.slug) || command.slug.includes("..")) {
        throw new Error(`Invalid skill slug '${command.slug}'`);
      }
      const writableSkillsRoot = path.resolve(piHome, "harness", "skills");
      const found = catalog.find((s) => s.slug === command.slug);
      if (found) {
        const rel = path.relative(writableSkillsRoot, path.resolve(found.filePath));
        const isInsideWritableRoot =
          rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
        if (!isInsideWritableRoot || found.rootKind !== "global_pi") {
          throw new Error(
            `Cannot remove external ${found.source} skill '${command.slug}' at '${found.filePath}'. Only skills under '${writableSkillsRoot}' can be removed.`,
          );
        }
      }
      const targetDir = path.resolve(writableSkillsRoot, command.slug);
      const targetRel = path.relative(writableSkillsRoot, targetDir);
      if (
        !targetRel ||
        targetRel.startsWith("..") ||
        path.isAbsolute(targetRel)
      ) {
        throw new Error(`Refusing to remove skill outside '${writableSkillsRoot}'`);
      }
      await rm(targetDir, { recursive: true, force: true });
      disabled.delete(command.slug);
      await writeDisabledSkillsSet(piHome, disabled);
      return { ok: true, removed: command.slug };
    }
    return { ok: false, action: command.action };
  };

  const runOAuthLogin = async (providerId: string): Promise<void> => {
    if (options.onOAuthLogin) {
      await options.onOAuthLogin(providerId);
      return;
    }
    throw new Error(
      `OAuth login for '${providerId}' requires interactive host callback`,
    );
  };

  return {
    watchConversation,
    listSessions,
    createNewSession,
    switchSession,
    undoLastTurn,
    watchTaskGraph,
    watchStatus,
    submitPrompt,
    steerActiveRun,
    queuePrompt,
    listQueuedPrompts,
    clearQueuedPrompts,
    runShellEscape,
    abortActiveRun,
    switchModel,
    switchRole,
    setThinkingLevel,
    resolveCheckpoint,
    steerSubagent,
    stopSubagent,
    retrySubagent,
    getHarnessDiff,
    undoLastHarnessEdit,
    setRsiPaused,
    previewContext,
    listSimRecords,
    getAutocompleteIndex,
    manageCustomProviders,
    manageSkills,
    runOAuthLogin,
  };
}
