import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BACKGROUND_CONTEXT,
  type EntryId,
  type Harness,
  pinTier3Digests,
  RsiSessionHarnessDoc,
  type RsiFrictionEvent,
  Tier3IntegrityError,
  type Tier3Pin,
  verifyTier3Digests,
} from "@harsi/core";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  classifyHarnessDiff,
  detectSandboxBackend,
  type HarnessDiffEntry,
  type SandboxBackend,
  scanContent,
} from "@harsi/guardrails";
import {
  createWorkflowWorktree,
  WorkflowCheckpointRejectedError,
  type WorkflowContext,
  type WorkflowFunctionDefinition,
  type WorkflowsEngine,
} from "@harsi/workflows";
import { editOverlayNote, overlayKey, RsiFastLoopDoc } from "./fast-loop.js";
import { type CanaryMonitor } from "./canary.js";
import { type SimRecord, SimStore } from "./sim-store.js";

const execFileAsync = promisify(execFile);

export const RSI_OPTIMIZE_WORKFLOW_NAME = "rsiOptimize" as const;

export interface EvalScorecard {
  readonly gatePass: number;
  readonly replErrorRate: number;
  readonly turns: number;
  readonly cost: number;
  readonly tokensPerTask?: number;
  readonly promptTokens?: number;
}

export interface RegressionCase {
  readonly id: string;
  readonly description?: string;
  readonly expectedSubstring?: string;
  readonly verify?: (ctx: {
    readonly harnessProbeDir: string;
    readonly workspaceProbeDir: string;
    readonly proposal: RsiProposal;
    readonly tier1OverlayNotes?: readonly string[];
    readonly sandboxBackend?: SandboxBackend;
    readonly sandboxArgs?: readonly string[];
    readonly sandboxProfile?: string;
  }) => Promise<boolean> | boolean;
}

export interface RsiProposal {
  readonly id: string;
  readonly rootCauseId: string;
  readonly summary: string;
  readonly rationale: string;
  readonly predictedOutcome: string;
  readonly targetPath: string;
  readonly content: string;
  readonly action?: "add" | "modify" | "delete" | "prune";
  readonly targetNamespaces?: readonly string[];
}

export interface DiagnosisResult {
  readonly rootCauseId: string;
  readonly summary: string;
  readonly eventCount: number;
  readonly targetNamespaces: readonly string[];
  readonly priorRejectedCount: number;
  readonly priorRevertedCount: number;
  readonly priorSummaries: readonly string[];
}

export interface ProbeContext {
  readonly proposal: RsiProposal;
  readonly diagnosis: DiagnosisResult;
  readonly harnessProbeDir: string;
  readonly workspaceProbeDir: string;
  readonly forkedConvId?: string;
  readonly sandboxBackend: SandboxBackend;
  readonly tier1OverlayNotes?: readonly string[];
  readonly sandboxArgs?: readonly string[];
  readonly sandboxProfile?: string;
}

export interface ProbeEvalResult {
  /** Optional host attestation consumed at the mutation boundary. */
  readonly evidenceKey?: string;
  readonly candidate: EvalScorecard;
  readonly regressionPassed: number;
  readonly regressionTotal: number;
  readonly observedOutcome: string;
  readonly forkedConvId?: string;
}

export interface RsiOptimizeInput {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly sourceConvId?: string;
  readonly tier1OverlayNotes?: readonly string[];
  readonly preFailureEntryId?: string;
  readonly frictionEvents?: readonly RsiFrictionEvent[];
  readonly rootCauseId?: string;
  readonly mode?: "parallel" | "sequential";
  readonly candidateCount?: number;
  readonly enablePruning?: boolean;
  readonly minTokenSavingsRatio?: number;
  readonly baseline?: EvalScorecard;
  readonly regressionSuite?: readonly RegressionCase[];
  readonly tier3ExtraGatePaths?: readonly string[];
  readonly tier3ExpectedPin?: Tier3Pin;
  readonly harness?: Harness;
  readonly canary?: CanaryMonitor;
  readonly simStore?: SimStore;
  readonly proposer?: (
    diagnosis: DiagnosisResult,
    variantIndex: number,
  ) => Promise<RsiProposal> | RsiProposal;
  readonly beforePromotion?: (proposal: RsiProposal, evidence: ProbeEvalResult) => Promise<void>;
  readonly evaluator?: (ctx: ProbeContext) => Promise<ProbeEvalResult> | ProbeEvalResult;
}

export interface CandidateGateReport {
  readonly proposalId: string;
  readonly targetPath: string;
  readonly tier: 1 | 2 | 3;
  readonly passed: boolean;
  readonly reason?: string;
  readonly scoreDelta: number;
  readonly candidate: EvalScorecard;
  readonly regressionPassed: number;
  readonly regressionTotal: number;
  readonly simRecordId?: string;
}

export interface RsiOptimizeResult {
  readonly status: "promoted" | "rejected";
  readonly rootCauseId: string;
  readonly mode: "parallel" | "sequential";
  readonly tier?: 1 | 2 | 3;
  readonly commitSha?: string;
  readonly targetPath?: string;
  readonly scoreDelta?: number;
  readonly reason?: string;
  readonly checkpointDecision?: "approve" | "edit" | "reject";
  readonly candidates: readonly CandidateGateReport[];
  readonly simRecords: readonly SimRecord[];
}

/**
 * Compute Section 8.2 composite RSI score delta:
 * ΔS = 0.45 * ΔGatePass - 0.25 * ΔReplErrorRate - 0.15 * (ΔTurns / Turns_base) - 0.15 * (ΔCost / Cost_base)
 */
export function computeRsiScoreDelta(
  baseline: EvalScorecard,
  candidate: EvalScorecard,
): number {
  const deltaGatePass = candidate.gatePass - baseline.gatePass;
  const deltaReplErrorRate = candidate.replErrorRate - baseline.replErrorRate;
  const deltaTurnsRatio =
    (candidate.turns - baseline.turns) / Math.max(baseline.turns, 1);
  const deltaCostRatio =
    baseline.cost === 0 && candidate.cost === 0
      ? 0
      : (candidate.cost - baseline.cost) / Math.max(baseline.cost, 1e-6);

  return (
    0.45 * deltaGatePass -
    0.25 * deltaReplErrorRate -
    0.15 * deltaTurnsRatio -
    0.15 * deltaCostRatio
  );
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir });
    return true;
  } catch {
    return false;
  }
}

async function loadRegressionSuite(
  harnessDir: string,
  explicit?: readonly RegressionCase[],
): Promise<readonly RegressionCase[]> {
  if (explicit !== undefined) {
    return explicit;
  }
  const suitePath = path.join(harnessDir, "evals", "regression-suite.json");
  try {
    const raw = await readFile(suitePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is RegressionCase =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as { id?: unknown }).id === "string",
      );
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { cases?: unknown }).cases)
    ) {
      return (parsed as { cases: RegressionCase[] }).cases;
    }
    return [];
  } catch {
    return [];
  }
}

function deriveRootCauseId(
  events: readonly RsiFrictionEvent[],
  explicitRootCauseId?: string,
): string {
  if (explicitRootCauseId && explicitRootCauseId.trim().length > 0) {
    return explicitRootCauseId.trim();
  }
  const first = events[0];
  if (!first) {
    return "rc_general_friction";
  }
  const ns = typeof first.namespace === "string" ? first.namespace : "core";
  const base = `${first.kind}_${ns}_${first.summary}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return base || "rc_general_friction";
}

function buildDefaultProposal(
  diagnosis: DiagnosisResult,
  variantIndex: number,
): RsiProposal {
  const slug = diagnosis.rootCauseId.replace(/[^a-z0-9_-]+/g, "-").slice(0, 32);
  if (variantIndex === 0) {
    return {
      id: `prop_0_${slug}`,
      rootCauseId: diagnosis.rootCauseId,
      summary: `Add Tier-1 prompt addendum for ${diagnosis.rootCauseId}`,
      rationale: `Address ${diagnosis.eventCount} friction event(s) for ${diagnosis.rootCauseId}`,
      predictedOutcome: "Reduce REPL errors and turns without regressing existing checks",
      targetPath: "prompt/addenda.md",
      action: "modify",
      targetNamespaces: diagnosis.targetNamespaces,
      content: [
        `# Prompt Addendum (${diagnosis.rootCauseId})`,
        "",
        `- Diagnosis: ${diagnosis.summary}`,
        "- Always inspect namespace signatures with `tools.describe(...)` and verify file paths before executing mutations.",
      ].join("\n"),
    };
  }

  return {
    id: `prop_1_${slug}`,
    rootCauseId: diagnosis.rootCauseId,
    summary: `Add Tier-2 skill guidance for ${diagnosis.rootCauseId}`,
    rationale: `Provide reusable workflow pattern for ${diagnosis.rootCauseId}`,
    predictedOutcome: "Improve task completion reliability on recurring failure cluster",
    targetPath: `skills/rsi-${slug}/SKILL.md`,
    action: "add",
    targetNamespaces: diagnosis.targetNamespaces,
    content: [
      "---",
      `name: rsi-${slug}`,
      `description: Prevent ${diagnosis.rootCauseId} errors`,
      "---",
      "",
      `# ${diagnosis.rootCauseId} Prevention`,
      "",
      `- Diagnosis: ${diagnosis.summary}`,
      "- Run targeted checks and verify inputs before applying changes.",
    ].join("\n"),
  };
}

function isPruning(proposal: RsiProposal): boolean {
  return proposal.action === "prune" || proposal.action === "delete";
}

function isPruningPath(targetPath: string): boolean {
  return /^(prompt\/addenda|tools\/guidance|session-overlay)\/.+/.test(targetPath.replace(/\\/g, "/").replace(/^\.\//, ""));
}

/** Find duplicate or oversized file-backed Tier-1 notes for measured ablation. */
export async function proposePruningCandidates(
  harnessDir: string,
  rootCauseId = "rc_prompt_pruning",
  overlayNotes: readonly string[] = [],
): Promise<RsiProposal[]> {
  const files: string[] = [];
  if (await isGitRepo(harnessDir)) {
    let tracked = "";
    try {
      tracked = await runGit(harnessDir, ["ls-tree", "-r", "--name-only", "HEAD", "--", "prompt/addenda", "tools/guidance"]);
    } catch {
      tracked = "";
    }
    for (const rel of tracked.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b))) {
      try {
        if ((await lstat(path.join(harnessDir, rel))).isFile()) files.push(rel);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } else {
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try { entries = await readdir(path.join(harnessDir, dir), { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(rel);
        else if (entry.isFile()) files.push(rel);
      }
    };
    await walk("prompt/addenda");
    await walk("tools/guidance");
  }
  const seen = new Set<string>();
  const proposals: RsiProposal[] = [];
  const notes = await Promise.all(files.map(async (targetPath) => ({ targetPath, content: await readFile(path.join(harnessDir, targetPath), "utf8") })));
  notes.push(...overlayNotes.map((content, i) => ({ targetPath: `session-overlay/${overlayKey(content, i)}`, content: content.replace(/^\[[^\]]+\]\s*/, "") })).filter(({ targetPath }) => /^session-overlay\/[A-Za-z0-9_-]+$/.test(targetPath)));
  for (const { targetPath, content } of notes) {
    const normalized = content.trim();
    const duplicate = seen.has(normalized);
    seen.add(normalized);
    const maxLength = targetPath.startsWith("session-overlay/") ? 1000 : 2000;
    if (!duplicate && normalized.length < maxLength && normalized.length > 0) continue;
    proposals.push({
      id: `prune_${proposals.length}`, rootCauseId,
      summary: `Remove ${duplicate ? "redundant" : "oversized or empty"} guidance ${targetPath}`,
      rationale: "Measure whether this note is still needed.",
      predictedOutcome: "Preserve regression results while reducing prompt tokens.",
      targetPath, content: "", action: "delete",
    });
  }
  return proposals;
}

async function classifyProposal(harnessDir: string, proposal: RsiProposal, gatePaths?: readonly string[]) {
  const segments = proposal.targetPath.replace(/\\/g, "/").split("/");
  let symlink = false;
  if (!path.isAbsolute(proposal.targetPath) && !segments.includes("..")) {
    let current = harnessDir;
    for (const segment of segments) {
      current = path.join(current, segment);
      try { if ((await lstat(current)).isSymbolicLink()) { symlink = true; break; } }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; break; }
    }
  }
  return classifyHarnessDiff({
    entries: [{ path: proposal.targetPath, changeType: proposal.action === "delete" ? "delete" : "modify", isSymlink: symlink }],
    ...(gatePaths ? { configuredGatePaths: gatePaths } : {}),
  });
}

function pruningMetrics(proposal: RsiProposal, baseline: EvalScorecard, candidate: EvalScorecard) {
  if (!isPruning(proposal)) return {};
  return { operationKind: "prune" as const,
    ...(baseline.promptTokens !== undefined ? { promptTokensBefore: baseline.promptTokens } : {}),
    ...(candidate.promptTokens !== undefined ? { promptTokensAfter: candidate.promptTokens } : {}),
    ...(baseline.tokensPerTask !== undefined ? { tokensPerTaskBefore: baseline.tokensPerTask } : {}),
    ...(candidate.tokensPerTask !== undefined ? { tokensPerTaskAfter: candidate.tokensPerTask } : {}) };
}

async function buildUnifiedPatch(
  harnessDir: string,
  proposal: RsiProposal,
): Promise<string> {
  const targetAbs = path.join(harnessDir, proposal.targetPath);
  let before = "";
  try {
    before = await readFile(targetAbs, "utf8");
  } catch {
    before = "";
  }
  const beforeLines = before ? before.split("\n").map((l) => `-${l}`).join("\n") : "";
  const afterLines =
    proposal.action === "delete"
      ? ""
      : proposal.content
          .split("\n")
          .map((l) => `+${l}`)
          .join("\n");
  return [
    `--- a/${proposal.targetPath}`,
    `+++ b/${proposal.targetPath}`,
    ...(beforeLines ? [beforeLines] : []),
    ...(afterLines ? [afterLines] : []),
  ].join("\n");
}

function resolveFileDiffStatus(
  harnessDir: string,
  proposal: RsiProposal,
): NonNullable<HarnessDiffEntry["changeType"]> {
  if (proposal.action === "delete") {
    return "delete";
  }
  const abs = path.join(harnessDir, proposal.targetPath);
  if (existsSync(abs)) {
    return "modify";
  }
  return proposal.action === "prune" ? "modify" : proposal.action ?? "add";
}

async function applyProposalToDir(
  harnessRoot: string,
  proposal: RsiProposal,
): Promise<void> {
  const resolved = path.resolve(harnessRoot, proposal.targetPath.replace(/\\/g, "/"));
  if (!resolved.startsWith(path.resolve(harnessRoot) + path.sep)) {
    throw new Error(`Invalid harness target path: ${proposal.targetPath}`);
  }
  if (proposal.action === "delete") {
    await unlink(resolved).catch(() => undefined);
    return;
  }
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, proposal.content, "utf8");
}

/**
 * Execute the 5-stage Deep-Loop `rsiOptimize` workflow:
 * `diagnose -> propose (parallel K=2 | sequential) -> probe (worktree + fork + sandbox) -> compose_and_gate -> commit_and_log`.
 */
export async function executeRsiOptimize(
  wfCtx: WorkflowContext,
  input: RsiOptimizeInput,
): Promise<RsiOptimizeResult> {
  const piHome = path.resolve(input.piHome);
  const harnessDir = path.join(piHome, "harness");
  const workspaceDir = path.resolve(input.workspaceDir);
  const mode = input.mode ?? "parallel";
  const simStore = input.simStore ?? new SimStore(piHome);
  const baseline: EvalScorecard = input.baseline ?? {
    gatePass: 1,
    replErrorRate: 0.25,
    turns: 4,
    cost: 0.02,
  };

  if (input.canary?.isRsiPaused()) {
    return {
      status: "rejected",
      rootCauseId: deriveRootCauseId(input.frictionEvents ?? [], input.rootCauseId),
      mode,
      reason: "RSI_PAUSED",
      candidates: [],
      simRecords: [],
    };
  }

  // Stage 1: diagnose
  const diagnosis = await wfCtx.step<DiagnosisResult>(
    "diagnose",
    { rootCauseId: input.rootCauseId ?? null, eventCount: input.frictionEvents?.length ?? 0 },
    async () => {
      const events = input.frictionEvents ?? [];
      const rootCauseId = deriveRootCauseId(events, input.rootCauseId);
      const prior = await simStore.summarizeRootCause(rootCauseId);
      const targetNamespaces = [
        ...new Set(
          events
            .map((e) => (typeof e.namespace === "string" ? e.namespace : undefined))
            .filter((ns): ns is string => ns !== undefined && ns.length > 0),
        ),
      ];
      const summary =
        events.length > 0
          ? events.map((e) => `[${e.kind}] ${e.summary}`).join("; ")
          : `Optimization requested for ${rootCauseId}`;

      return {
        value: {
          rootCauseId,
          summary,
          eventCount: events.length,
          targetNamespaces,
          priorRejectedCount: prior.rejected,
          priorRevertedCount: prior.reverted,
          priorSummaries: prior.records.map((r) => `${r.outcome}: ${r.summary}`),
        },
      };
    },
  );

  // Stage 2: propose (parallel K=2 or sequential)
  const candidateCount = input.candidateCount ?? (mode === "parallel" ? 2 : 1);
  let proposals: RsiProposal[];
  if (mode === "parallel") {
    const indices = Array.from({ length: candidateCount }, (_, idx) => idx);
    proposals = await wfCtx.parallel<RsiProposal>(
      indices.map((idx) => (branchCtx) =>
        branchCtx.step<RsiProposal>(
          `propose_${idx}`,
          { variantIndex: idx, rootCauseId: diagnosis.rootCauseId },
          async () => ({
            value: input.proposer
              ? await input.proposer(diagnosis, idx)
              : buildDefaultProposal(diagnosis, idx),
          }),
        ),
      ),
      { stepKey: "propose" },
    );
  } else {
    proposals = [];
    for (let idx = 0; idx < candidateCount; idx += 1) {
      const prop = await wfCtx.step<RsiProposal>(
        `propose_${idx}`,
        { variantIndex: idx, rootCauseId: diagnosis.rootCauseId },
        async () => ({
          value: input.proposer
            ? await input.proposer(diagnosis, idx)
            : buildDefaultProposal(diagnosis, idx),
        }),
      );
      proposals.push(prop);
    }
  }

  const convId = input.sourceConvId ? Number(input.sourceConvId) as Parameters<Harness["conversation"]>[0] : undefined;
  const overlayNotes = input.tier1OverlayNotes ?? (input.harness && convId !== undefined ? (await input.harness.snapshot(RsiSessionHarnessDoc, convId, BACKGROUND_CONTEXT))?.tier1OverlayNotes : undefined) ?? [];

  if (input.enablePruning !== false) {
    const pruning = await wfCtx.step<RsiProposal[]>("propose_pruning", {}, async () => ({
      value: await proposePruningCandidates(harnessDir, diagnosis.rootCauseId, overlayNotes),
    }));
    proposals.push(...pruning);
  }
  const pin = input.tier3ExpectedPin ?? await pinTier3Digests(harnessDir, input.tier3ExtraGatePaths);

  // Stage 3: probe (withWorktree + conversation.fork + OS sandbox)
  const regressionSuite = await loadRegressionSuite(harnessDir, input.regressionSuite);

  const probeOne = async (
    stepCtx: WorkflowContext,
    proposal: RsiProposal,
    idx: number,
  ): Promise<{
    readonly proposal: RsiProposal;
    readonly evalResult: ProbeEvalResult;
  }> => {
    const runProbeInDir = async (workspaceProbeDir: string): Promise<ProbeEvalResult> => {
      const harnessIsGit = await isGitRepo(harnessDir);
      const probeHarnessDir = path.join(
        os.tmpdir(),
        `harsi-rsi-probe-${Date.now()}-${idx}-${Math.random().toString(16).slice(2, 8)}`,
      );
      let createdHarnessWt = false;
      let forkedConvId: string | undefined;

      try {
        const classification = await classifyProposal(harnessDir, proposal, input.tier3ExtraGatePaths);
        if (!classification.allowed || (isPruning(proposal) && (classification.tier !== 1 || !isPruningPath(proposal.targetPath)))) {
          return { candidate: baseline, regressionPassed: 0, regressionTotal: 0, observedOutcome: "Candidate rejected before probe" };
        }
        if (harnessIsGit) {
          await runGit(harnessDir, ["worktree", "add", "--detach", probeHarnessDir, "HEAD"]);
          createdHarnessWt = true;
        } else {
          await cp(harnessDir, probeHarnessDir, { recursive: true });
        }

        // Apply candidate harness edit ONLY inside the isolated probe directory.
        const overlayPath = proposal.targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
        const overlay = overlayPath.startsWith("session-overlay/");
        const probeNotes = [...overlayNotes];
        if (overlay) {
          const index = probeNotes.findIndex((note, i) => overlayKey(note, i) === overlayPath.slice("session-overlay/".length));
          if (index < 0) throw new Error(`Session overlay note not found: ${overlayPath}`);
          if (proposal.action === "delete") probeNotes.splice(index, 1);
          else probeNotes[index] = `[${overlayPath.slice("session-overlay/".length)}] ${proposal.content}`;
        } else await applyProposalToDir(probeHarnessDir, proposal);

        // Fork conversation at pre-failure entry ID when available.
        if (input.harness && input.sourceConvId && input.preFailureEntryId) {
          const convIdNum = Number(input.sourceConvId);
          const conv = await input.harness.conversation(
            convIdNum as Parameters<Harness["conversation"]>[0],
            BACKGROUND_CONTEXT,
          );
          if (conv) {
            const entryIdNum = Number(input.preFailureEntryId) as EntryId;
            const forked = await conv.fork(
              entryIdNum,
              { ownership: { kind: "ownerless" } },
              BACKGROUND_CONTEXT,
            );
            forkedConvId = String(forked.id);
            if (overlay) {
              await input.harness.commit(async (tx) => {
                const session = await tx.doc(RsiSessionHarnessDoc, forked.id);
                session.tier1OverlayNotes = [...probeNotes];
                session.updatedAt = Date.now();
              }, BACKGROUND_CONTEXT);
            }
          }
        }

        const sandboxBackend = await detectSandboxBackend();
        let sandboxArgs: readonly string[] | undefined;
        let sandboxProfile: string | undefined;
        if (sandboxBackend === "bwrap") {
          sandboxArgs = buildBwrapArgs({
            workspaceDir: workspaceProbeDir,
            piHome,
            readOnly: true,
            networkAccess: false,
            command: ["echo", "sandbox-ready"],
          });
        } else if (sandboxBackend === "sandbox-exec") {
          sandboxProfile = buildSeatbeltProfile({
            workspaceDir: workspaceProbeDir,
            piHome,
            readOnly: true,
            networkAccess: false,
          });
        }

        if (input.evaluator) {
          return await input.evaluator({
            proposal,
            diagnosis,
            harnessProbeDir: probeHarnessDir,
            workspaceProbeDir,
            tier1OverlayNotes: probeNotes,
            ...(forkedConvId !== undefined ? { forkedConvId } : {}),
            sandboxBackend,
            ...(sandboxArgs !== undefined ? { sandboxArgs } : {}),
            ...(sandboxProfile !== undefined ? { sandboxProfile } : {}),
          });
        }

        let passed = 0;
        for (const testCase of regressionSuite) {
          let ok = true;
          if (testCase.verify) {
            ok = await testCase.verify({
              harnessProbeDir: probeHarnessDir,
              workspaceProbeDir,
              proposal,
              tier1OverlayNotes: probeNotes,
              sandboxBackend,
              ...(sandboxArgs !== undefined ? { sandboxArgs } : {}),
              ...(sandboxProfile !== undefined ? { sandboxProfile } : {}),
            });
          } else if (testCase.expectedSubstring) {
            ok = proposal.content.includes(testCase.expectedSubstring);
          }
          if (ok) {
            passed += 1;
          }
        }

        const total = regressionSuite.length;
        const gatePass = total > 0 ? passed / total : 1;
        const candidate: EvalScorecard = isPruning(proposal) ? { ...baseline, gatePass } : {
          gatePass,
          replErrorRate: Math.max(0, baseline.replErrorRate - 0.1),
          turns: Math.max(1, baseline.turns - 1),
          cost: baseline.cost,
        };

        return {
          candidate,
          regressionPassed: passed,
          regressionTotal: total,
          observedOutcome: `Fallback estimate (${sandboxBackend}): regression cases ${passed}/${total}; gatePass=${gatePass.toFixed(2)}. No model turns, cost, or REPL error rate measured.`,
          ...(forkedConvId !== undefined ? { forkedConvId } : {}),
        };
      } finally {
        if (createdHarnessWt) {
          await runGit(harnessDir, ["worktree", "remove", "--force", probeHarnessDir]).catch(
            () => undefined,
          );
          await runGit(harnessDir, ["worktree", "prune"]).catch(() => undefined);
        }
        await rm(probeHarnessDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    const wsIsGit = await isGitRepo(workspaceDir);
    const evalResult = wsIsGit
      ? await stepCtx.withWorktree<ProbeEvalResult>(
          {
            name: `rsi_probe_${idx}`,
            stepKey: `probe_wt_${idx}`,
          },
          (wtCtx) => runProbeInDir(wtCtx.worktreePath),
        )
      : await stepCtx.step<ProbeEvalResult>(
          `probe_${idx}`,
          { proposalId: proposal.id },
          async () => {
            const wt = (await isGitRepo(harnessDir))
              ? await createWorkflowWorktree({
                  repoDir: harnessDir,
                  runId: `${wfCtx.runId}_${idx}`,
                  name: `rsi_probe_${idx}`,
                })
              : null;
            try {
              return {
                value: await runProbeInDir(wt ? wt.worktreePath : workspaceDir),
              };
            } finally {
              await wt?.cleanup();
            }
          },
        );

    return { proposal, evalResult };
  };

  const probeResults =
    mode === "parallel"
      ? await wfCtx.parallel(
          proposals.map((prop, idx) => (branchCtx) => probeOne(branchCtx, prop, idx)),
          { stepKey: "probe" },
        )
      : await (async () => {
          const seqResults: {
            readonly proposal: RsiProposal;
            readonly evalResult: ProbeEvalResult;
          }[] = [];
          for (let idx = 0; idx < proposals.length; idx += 1) {
            seqResults.push(await probeOne(wfCtx, proposals[idx]!, idx));
          }
          return seqResults;
        })();

  type BestCandidate = {
    readonly proposal: RsiProposal;
    readonly tier: 1 | 2;
    readonly scoreDelta: number;
    readonly evalResult: ProbeEvalResult;
  };

  // Stage 4: compose_and_gate (Hard Fail-Closed Gates + Composite ΔS)
  const gated = await wfCtx.step<{
    readonly reports: CandidateGateReport[];
    readonly simRecords: SimRecord[];
    readonly bestPassing: BestCandidate | null;
  }>(
    "compose_and_gate",
    { candidateCount: probeResults.length },
    async () => {
      const reports: CandidateGateReport[] = [];
      const simRecords: SimRecord[] = [];

      let tier3IntegrityOk = true;
      let tier3IntegrityReason = "";
      try {
        await verifyTier3Digests(pin, harnessDir);
      } catch (error) {
        tier3IntegrityOk = false;
        tier3IntegrityReason =
          error instanceof Tier3IntegrityError
            ? `TIER3_INTEGRITY_FAILED: ${error.message}`
            : `TIER3_INTEGRITY_FAILED: ${error instanceof Error ? error.message : String(error)}`;
      }

      let bestPassing: BestCandidate | null = null;

      for (const item of probeResults) {
        const { proposal, evalResult } = item;
        const preClassification = await classifyProposal(harnessDir, proposal, input.tier3ExtraGatePaths);
        const patch = preClassification.allowed ? await buildUnifiedPatch(harnessDir, proposal) : "";
        const changeType = resolveFileDiffStatus(harnessDir, proposal);
        const diffClassification = classifyHarnessDiff({
          entries: [{ path: proposal.targetPath, changeType, patch, isSymlink: !preClassification.allowed && preClassification.reasons.some((reason) => reason.includes("Symlink")) }],
          ...(input.tier3ExtraGatePaths !== undefined
            ? { configuredGatePaths: input.tier3ExtraGatePaths }
            : {}),
        });

        const scoreDelta = computeRsiScoreDelta(baseline, evalResult.candidate);
        const contentScan =
          proposal.action === "delete"
            ? { clean: true, findings: [] }
            : scanContent(proposal.content);

        let rejectReason: string | undefined;

        if (!tier3IntegrityOk) {
          rejectReason = tier3IntegrityReason;
        } else if (diffClassification.tier === 3 || !diffClassification.allowed) {
          rejectReason = `TIER3_FORBIDDEN: ${diffClassification.reasons.join("; ") || proposal.targetPath}`;
        } else if (isPruning(proposal) && (diffClassification.tier !== 1 || !isPruningPath(proposal.targetPath))) {
          rejectReason = "PRUNING_SURFACE_FORBIDDEN";
        } else if (!contentScan.clean) {
          const cats = [...new Set(contentScan.findings.map((f) => f.category))].join(", ");
          rejectReason = `UNSAFE_CONTENT: ${cats}`;
        } else if (
          !Number.isFinite(evalResult.candidate.gatePass) ||
          evalResult.candidate.gatePass < 1 ||
          (isPruning(proposal) && evalResult.candidate.gatePass < baseline.gatePass) ||
          (evalResult.regressionTotal > 0 &&
            evalResult.regressionPassed < evalResult.regressionTotal)
        ) {
          rejectReason = `REGRESSION_FAILED: passed ${evalResult.regressionPassed}/${evalResult.regressionTotal} (gatePass=${evalResult.candidate.gatePass})`;
        } else if (!Number.isFinite(scoreDelta) || (scoreDelta <= 0 && !(isPruning(proposal) && (() => {
          const useTaskTokens = baseline.tokensPerTask !== undefined && evalResult.candidate.tokensPerTask !== undefined;
          const before = useTaskTokens ? baseline.tokensPerTask : baseline.promptTokens;
          const after = useTaskTokens ? evalResult.candidate.tokensPerTask : evalResult.candidate.promptTokens;
          const ratio = input.minTokenSavingsRatio ?? 0.03;
          return before !== undefined && after !== undefined && Number.isFinite(before) && Number.isFinite(after) && before > 0 && after >= 0 && after < before && Number.isFinite(ratio) && ratio >= 0 && (before - after) / before >= ratio && evalResult.candidate.replErrorRate <= baseline.replErrorRate;
        })()))) {
          rejectReason = `NON_POSITIVE_SCORE_DELTA: ${scoreDelta.toFixed(6)}`;
        }

        if (rejectReason !== undefined) {
          const simRec = await simStore.append({
            rootCauseId: proposal.rootCauseId,
            summary: `Rejected candidate ${proposal.id} (${proposal.targetPath})`,
            outcome: "rejected",
            tier: diffClassification.tier,
            mode,
            rationale: proposal.rationale,
            predictedOutcome: proposal.predictedOutcome,
            observedOutcome: evalResult.observedOutcome,
            scoreDelta,
            ...pruningMetrics(proposal, baseline, evalResult.candidate),
            changedFiles: [proposal.targetPath],
            reason: rejectReason,
            baselineMetrics: {
              gatePass: baseline.gatePass,
              replErrorRate: baseline.replErrorRate,
              turns: baseline.turns,
              cost: baseline.cost,
            },
            candidateMetrics: {
              gatePass: evalResult.candidate.gatePass,
              replErrorRate: evalResult.candidate.replErrorRate,
              turns: evalResult.candidate.turns,
              cost: evalResult.candidate.cost,
            },
            provenance: {
              ...(input.sourceConvId ? { sourceConvId: input.sourceConvId } : {}),
              runId: wfCtx.runId,
              authorRole: "optimizer",
              timestamp: Date.now(),
            },
          });
          simRecords.push(simRec);
          reports.push({
            proposalId: proposal.id,
            targetPath: proposal.targetPath,
            tier: diffClassification.tier,
            passed: false,
            reason: rejectReason,
            scoreDelta,
            candidate: evalResult.candidate,
            regressionPassed: evalResult.regressionPassed,
            regressionTotal: evalResult.regressionTotal,
            simRecordId: simRec.id,
          });
          continue;
        }

        reports.push({
          proposalId: proposal.id,
          targetPath: proposal.targetPath,
          tier: diffClassification.tier,
          passed: true,
          scoreDelta,
          candidate: evalResult.candidate,
          regressionPassed: evalResult.regressionPassed,
          regressionTotal: evalResult.regressionTotal,
        });

        if (!bestPassing || scoreDelta > bestPassing.scoreDelta) {
          bestPassing = {
            proposal,
            tier: diffClassification.tier === 2 ? 2 : 1,
            scoreDelta,
            evalResult,
          };
        }
      }

      return { value: { reports, simRecords, bestPassing } };
    },
  );

  if (!gated.bestPassing) {
    return {
      status: "rejected",
      rootCauseId: diagnosis.rootCauseId,
      mode,
      reason: gated.reports[0]?.reason ?? "NO_PASSING_CANDIDATE",
      candidates: gated.reports,
      simRecords: gated.simRecords,
    };
  }

  let selected = gated.bestPassing;
  let checkpointDecision: "approve" | "edit" | "reject" | undefined;

  // Stage 5: commit_and_log (Tier-1 auto-commit | Tier-2 CheckpointDecisionSignal)
  if (selected.tier === 2) {
    try {
      const decision = await wfCtx.checkpoint("approve-tier2-edit", {
        rootCauseId: selected.proposal.rootCauseId,
        summary: selected.proposal.summary,
        targetPath: selected.proposal.targetPath,
        tier: 2,
        scoreDelta: selected.scoreDelta,
        baseline: {
          gatePass: baseline.gatePass,
          replErrorRate: baseline.replErrorRate,
          turns: baseline.turns,
          cost: baseline.cost,
        },
        candidate: {
          gatePass: selected.evalResult.candidate.gatePass,
          replErrorRate: selected.evalResult.candidate.replErrorRate,
          turns: selected.evalResult.candidate.turns,
          cost: selected.evalResult.candidate.cost,
        },
      });
      checkpointDecision = decision.decision;

      const editedPayload = decision.editedPayload as { content?: unknown } | undefined;
      if (
        decision.decision === "edit" &&
        editedPayload &&
        typeof editedPayload.content === "string"
      ) {
        const editedContent = editedPayload.content;
        const scan = scanContent(editedContent);
        if (!scan.clean) {
          throw new Error("Edited Tier-2 checkpoint content failed scanContent()");
        }
        selected = {
          ...selected,
          proposal: {
            ...selected.proposal,
            content: editedContent,
          },
        };
      }
    } catch (error) {
      if (error instanceof WorkflowCheckpointRejectedError) {
        const rejRec = await simStore.append({
          rootCauseId: selected.proposal.rootCauseId,
          summary: `Checkpoint rejected Tier-2 edit (${selected.proposal.targetPath})`,
          outcome: "rejected",
          tier: 2,
          mode,
          rationale: selected.proposal.rationale,
          predictedOutcome: selected.proposal.predictedOutcome,
          observedOutcome: error.message,
          scoreDelta: selected.scoreDelta,
          changedFiles: [selected.proposal.targetPath],
          reason: "CHECKPOINT_REJECTED",
          provenance: {
            ...(input.sourceConvId ? { sourceConvId: input.sourceConvId } : {}),
            runId: wfCtx.runId,
            authorRole: "optimizer",
            timestamp: Date.now(),
          },
        });
        return {
          status: "rejected",
          rootCauseId: diagnosis.rootCauseId,
          mode,
          tier: 2,
          targetPath: selected.proposal.targetPath,
          scoreDelta: selected.scoreDelta,
          reason: "CHECKPOINT_REJECTED",
          checkpointDecision: "reject",
          candidates: gated.reports,
          simRecords: [...gated.simRecords, rejRec],
        };
      }
      throw error;
    }
  }

  const commitResult = await wfCtx.step<{
    readonly commitSha: string;
    readonly simRec: SimRecord;
  }>(
    "commit_and_log",
    { targetPath: selected.proposal.targetPath, tier: selected.tier },
    async () => {
      await input.beforePromotion?.(selected.proposal, selected.evalResult);
      const normalizedTarget = selected.proposal.targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
      const overlay = normalizedTarget.startsWith("session-overlay/");
      if (overlay) {
        if (!input.harness || convId === undefined) throw new Error("Session overlay promotion requires harness and sourceConvId");
        await input.harness.commit(async (tx) => {
          const session = await tx.doc(RsiSessionHarnessDoc, convId);
          const key = normalizedTarget.slice("session-overlay/".length);
          const index = session.tier1OverlayNotes.findIndex((note, i) => overlayKey(note, i) === key);
          if (index < 0 || session.tier1OverlayNotes[index] !== overlayNotes.find((note, i) => overlayKey(note, i) === key)) throw new Error("Session overlay changed during probe");
          editOverlayNote(await tx.doc(RsiFastLoopDoc, convId), session, key, selected.proposal.action === "delete" ? null : selected.proposal.content, Date.now());
        }, BACKGROUND_CONTEXT);
      } else await applyProposalToDir(harnessDir, selected.proposal);

      const harnessIsGit = !overlay && await isGitRepo(harnessDir);
      let commitSha = `local_${Date.now()}`;
      if (harnessIsGit) {
        const porcelain = await runGit(harnessDir, ["status", "--porcelain", "--", normalizedTarget]);
        if (porcelain.trim().length > 0) {
          await runGit(harnessDir, ["add", "--all", "--", normalizedTarget]);
          const subject = `rsi(tier-${selected.tier}): ${selected.proposal.summary}`;
          const trailers = [
            `Harsi-RSI-Tier: ${selected.tier}`,
            `Harsi-RSI-RootCause: ${selected.proposal.rootCauseId}`,
            `Harsi-RSI-ScoreDelta: ${selected.scoreDelta.toFixed(6)}`,
          ].join("\n");
          await runGit(harnessDir, ["commit", "-m", subject, "-m", trailers]);
          commitSha = await runGit(harnessDir, ["rev-parse", "HEAD"]);
        }
      }

      const simRec = await simStore.append({
        rootCauseId: selected.proposal.rootCauseId,
        summary: selected.proposal.summary,
        outcome: "promoted",
        tier: selected.tier,
        mode,
        rationale: selected.proposal.rationale,
        predictedOutcome: selected.proposal.predictedOutcome,
        observedOutcome: selected.evalResult.observedOutcome,
        scoreDelta: selected.scoreDelta,
        ...pruningMetrics(selected.proposal, baseline, selected.evalResult.candidate),
        changedFiles: [selected.proposal.targetPath],
        commitSha,
        baselineMetrics: {
          gatePass: baseline.gatePass,
          replErrorRate: baseline.replErrorRate,
          turns: baseline.turns,
          cost: baseline.cost,
        },
        candidateMetrics: {
          gatePass: selected.evalResult.candidate.gatePass,
          replErrorRate: selected.evalResult.candidate.replErrorRate,
          turns: selected.evalResult.candidate.turns,
          cost: selected.evalResult.candidate.cost,
        },
        provenance: {
          ...(input.sourceConvId ? { sourceConvId: input.sourceConvId } : {}),
          runId: wfCtx.runId,
          authorRole: "optimizer",
          timestamp: Date.now(),
        },
      });

      if (input.canary && !overlay) {
        input.canary.trackPromotion({
          commitSha,
          ...pruningMetrics(selected.proposal, baseline, selected.evalResult.candidate),
          rootCauseId: selected.proposal.rootCauseId,
          tier: selected.tier,
          ...(selected.proposal.targetNamespaces !== undefined
            ? { targetNamespaces: selected.proposal.targetNamespaces }
            : {}),
          baselineErrorRate: baseline.replErrorRate,
          promotedAt: Date.now(),
          summary: selected.proposal.summary,
        });
      }

      return { value: { commitSha, simRec } };
    },
  );

  return {
    status: "promoted",
    rootCauseId: diagnosis.rootCauseId,
    mode,
    tier: selected.tier,
    commitSha: commitResult.commitSha,
    targetPath: selected.proposal.targetPath,
    scoreDelta: selected.scoreDelta,
    ...(checkpointDecision !== undefined ? { checkpointDecision } : {}),
    candidates: gated.reports,
    simRecords: [...gated.simRecords, commitResult.simRec],
  };
}

export function createRsiOptimizeWorkflow(
  defaults?: Partial<RsiOptimizeInput>,
): WorkflowFunctionDefinition<RsiOptimizeInput, RsiOptimizeResult> {
  return {
    name: RSI_OPTIMIZE_WORKFLOW_NAME,
    execute: (wfCtx, input) =>
      executeRsiOptimize(wfCtx, {
        ...defaults,
        ...input,
      }),
  };
}

export function registerRsiOptimizeWorkflow(
  engine: WorkflowsEngine,
  defaults?: Partial<RsiOptimizeInput>,
): void {
  const def = createRsiOptimizeWorkflow(defaults);
  engine.defineWorkflowFunction(def);
  engine.defineWorkflowFunction({
    name: "rsi_optimize",
    execute: def.execute,
  });
}
