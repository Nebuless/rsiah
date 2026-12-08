import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type Context,
  type ContextPreviewResult,
  type ContextPreviewSection,
  type ConversationId,
  GoalDoc,
  type PromptSection,
  RsiSessionHarnessDoc,
  section,
} from "@harsi/core";
import type { ModelProfile } from "./model-profile.js";

export const SECTION_4_1_ORDER = [
  "core",
  "repl-primer",
  "memory-policy",
  "standing-instructions",
  "role",
  "prompt-addenda",
  "goal-state",
  "instructions",
] as const;

export type PromptSectionName = (typeof SECTION_4_1_ORDER)[number];

export interface PromptAssemblyOptions {
  readonly piHome: string;
  readonly modelProfile: ModelProfile;
  readonly allowedNamespaces?: readonly string[];
  readonly roleBody?: string;
  readonly instructions?: string;
  /**
   * When true, `createPromptSections` appends an `instructions` section if `options.instructions` is defined.
   * Keep false when instructions are supplied via Pi Durable `AgentState.instructions`, which Pi Durable
   * already appends as the final `instructions` section.
   */
  readonly includeInstructionsSection?: boolean;
}

export interface PreviewContextInput extends PromptAssemblyOptions {
  readonly conversationId: ConversationId;
  readonly tier1OverlayNotes?: readonly string[];
  readonly activeGoal?: string | null;
  readonly goalStatus?: "idle" | "active" | "completed" | "stopped";
}

const DEFAULT_CORE_PROMPT = [
  "You are harsi, a disciplined coding and research agent with two execution tools: `repl_exec` (stateful sandboxed Python REPL) and `bash` (direct shell).",
  "Choose whichever route fits best: use `bash` for direct shell commands, git/build/test runs, or detached background jobs, and `repl_exec` for stateful Python computation, structured multi-step scripts, and host namespaces (`fs`, `mem`, `wf`, `roles`, `subagents`, `harness`, `refine`, `media`, `mcp`).",
  "Verify every claim against observed tool output and never fabricate file paths, symbols, or test results.",
].join("\n");

const DEFAULT_MEMORY_POLICY = [
  "Query project memory (`mem.search`) before repeating prior exploration.",
  "Save concise, high-signal architectural findings and decisions (`mem.save`) only after verifying them.",
].join("\n");

const DEFAULT_STANDING_INSTRUCTIONS = [
  "Follow repository conventions, keep edits minimal and verified, and respect all security boundaries.",
].join("\n");

const DEFAULT_ROLE_BODY = [
  "General-purpose software engineering role with access to workspace tools via Python namespaces.",
].join("\n");

function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

async function readTrimmedOptional(filePath: string, fallback: string): Promise<string> {
  try {
    const content = await readFile(filePath, "utf8");
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Build the static, deterministic REPL primer for a `ModelProfile` and active
 * namespace allowlist. Contains zero timestamps or per-turn counters.
 */
export function buildReplPrimer(
  modelProfile: ModelProfile,
  allowedNamespaces?: readonly string[],
): string {
  const namespaces =
    allowedNamespaces && allowedNamespaces.length > 0
      ? [...allowedNamespaces].sort((a, b) => a.localeCompare(b))
      : [
          "compact",
          "fs",
          "goal",
          "harness",
          "mem",
          "refine",
          "roles",
          "sh",
          "subagents",
          "tools",
          "wf",
        ];
  const nsLine = `Active Python namespaces: ${namespaces.join(", ")}.`;

  if (modelProfile === "small") {
    return [
      "You have two execution tools: `repl_exec` (stateful Python 3 REPL) and `bash` (direct `bash -lc` shell). Choose whichever route fits each step best.",
      "For `bash`: pass `{ command, timeout_s? }` for fast shell commands, builds, tests, or detached jobs (`nohup CMD > LOG 2>&1 &`).",
      "For `repl_exec`: write valid Python 3 code (no markdown fences needed); optionally provide `description` to summarize what the cell does.",
      nsLine,
      "Inspect any tool signature and 1-line example with `tools.describe(\"ns.fn\")` before guessing arguments.",
      "Do not open workspace files directly with Python `open()` when mutating or reading guarded paths; use `fs.*` and `sh.run`.",
      "Network namespaces: Python `subprocess` runs inside `bwrap`'s loopback-only netns (isolated from host/Tailscale), whereas `sh.run(...)` and `sh.spawn_bg(...)` run on the host network namespace (reachable from localhost/Tailscale); use `sh.spawn_bg(...)` for detached background servers.",
      "Use `sh.run(cmd, background_after_ms=300)` to promote a slow command; inspect result.backgrounded, result.pid and result.log_path.",
      "",
      "Few-shot idioms:",
      "1. Inspect directory and search code:",
      "   entries = fs.ls(\".\")",
      "   hits = fs.grep(\"TODO\", path=\"src\")",
      "   print(len(hits), hits[:3])",
      "2. Read and edit a file safely:",
      "   src = fs.read(\"src/app.py\", offset=1, limit=80)",
      "   diff = fs.edit(\"src/app.py\", \"old_call()\", \"new_call()\")",
      "   print(diff[\"unifiedDiff\"])",
      "3. Run tests and check exit code:",
      "   res = sh.run(\"npm test\", timeout=120.0)",
      "   print(res.exit_code, res.stdout[-500:])",
      "4. Slice large stdout saved to `_last_out` or call async namespaces with `await`:",
      "   # If stdout is truncated, inspect `_last_out[1000:2500]` in the next cell.",
      "   # Async calls like `compact.run()` or `refine.run(...)` support top-level `await`.",
      "   state = await refine.status()",
      "   print(state)",
    ].join("\n");
  }

  return [
    "Two execution tools — choose freely: `bash` (direct `bash -lc` shell with combined output, middle truncation + full log path, exit code, and elapsed time) and `repl_exec` (stateful Python 3 REPL with persistent globals across turns).",
    "Optionally provide `description` on `repl_exec` to summarize what the cell does.",
    nsLine,
    "Use `fs.*` and `sh.run` for guarded workspace I/O, and call `tools.describe(\"ns.fn\")` for compact API cards.",
    "Network namespaces: Python `subprocess` runs inside `bwrap`'s loopback-only netns, whereas `sh.run(...)` and `sh.spawn_bg(...)` execute on the host network namespace (reachable from localhost/Tailscale); use `sh.spawn_bg(cmd, cwd=None, log_path=None)` for detached background servers.",
    "Use `sh.run(cmd, background_after_ms=300)` to promote a slow command; inspect result.backgrounded, result.pid and result.log_path.",
    "Async helpers (`refine.*`, `compact.*`) support top-level `await`; truncated stdout is preserved in `_last_out`.",
  ].join("\n");
}

function formatHarnessNotes(notes: readonly string[]): string | undefined {
  const clean = notes.map((n) => n.trim()).filter((n) => n.length > 0);
  if (clean.length === 0) {
    return undefined;
  }
  return `<harness-notes>\n${clean.join("\n")}\n</harness-notes>`;
}

function formatActiveGoal(
  activeGoal: string | null | undefined,
  status: string | undefined,
): string | undefined {
  if (status !== "active" || !activeGoal || activeGoal.trim().length === 0) {
    return undefined;
  }
  return `<active-goal>\n${activeGoal.trim()}\n</active-goal>`;
}

/**
 * Create Pi Durable `PromptSection` providers in exact Section 4.1 order:
 * 1. `core` (`tag: false`)
 * 2. `repl-primer`
 * 3. `memory-policy`
 * 4. `standing-instructions`
 * 5. `role`
 * 6. `prompt-addenda` (`<harness-notes>`)
 * 7. `goal-state` (`<active-goal>`, only when active)
 * 8. `instructions` (when `includeInstructionsSection` is true or handled by `AgentState.instructions`)
 */
export function createPromptSections(
  options: PromptAssemblyOptions,
): readonly PromptSection[] {
  const harnessDir = path.join(path.resolve(options.piHome), "harness");
  const corePath = path.join(harnessDir, "prompt", "core.md");
  const memPolicyPath = path.join(harnessDir, "memory", "policy.md");
  const standingPath = path.join(harnessDir, "guardrails", "STANDING.md");

  const primerText = buildReplPrimer(options.modelProfile, options.allowedNamespaces);
  const roleText = (options.roleBody ?? DEFAULT_ROLE_BODY).trim();

  const sections: PromptSection[] = [
    section(
      "core",
      async () => readTrimmedOptional(corePath, DEFAULT_CORE_PROMPT),
      { tag: false },
    ),
    section("repl-primer", () => primerText),
    section("memory-policy", async () =>
      readTrimmedOptional(memPolicyPath, DEFAULT_MEMORY_POLICY),
    ),
    section("standing-instructions", async () =>
      readTrimmedOptional(standingPath, DEFAULT_STANDING_INSTRUCTIONS),
    ),
    section("role", () => roleText),
    section(
      "prompt-addenda",
      async (input, context: Context) => {
        const harnessDoc = await input.read.snapshot(
          RsiSessionHarnessDoc,
          input.conversationId,
          context,
        );
        if (!harnessDoc) {
          return undefined;
        }
        return formatHarnessNotes(harnessDoc.tier1OverlayNotes);
      },
      { tag: false },
    ),
    section(
      "goal-state",
      async (input, context: Context) => {
        const goalDoc = await input.read.snapshot(
          GoalDoc,
          input.conversationId,
          context,
        );
        if (!goalDoc) {
          return undefined;
        }
        return formatActiveGoal(goalDoc.activeGoal, goalDoc.status);
      },
      { tag: false },
    ),
  ];

  if (options.includeInstructionsSection && options.instructions !== undefined) {
    const instr = options.instructions.trim();
    if (instr.length > 0) {
      sections.push(section("instructions", () => instr));
    }
  }

  return sections;
}

/**
 * Assemble a `ContextPreviewResult` for `/context` inspection, reflecting exact
 * Section 4.1 ordering, token estimates, and prompt-cache prefix boundary.
 */
export async function previewContext(
  input: PreviewContextInput,
): Promise<ContextPreviewResult> {
  const harnessDir = path.join(path.resolve(input.piHome), "harness");
  const coreText = await readTrimmedOptional(
    path.join(harnessDir, "prompt", "core.md"),
    DEFAULT_CORE_PROMPT,
  );
  const primerText = `<repl-primer>\n${buildReplPrimer(input.modelProfile, input.allowedNamespaces)}\n</repl-primer>`;
  const memPolicyRaw = await readTrimmedOptional(
    path.join(harnessDir, "memory", "policy.md"),
    DEFAULT_MEMORY_POLICY,
  );
  const memPolicyText = `<memory-policy>\n${memPolicyRaw}\n</memory-policy>`;
  const standingRaw = await readTrimmedOptional(
    path.join(harnessDir, "guardrails", "STANDING.md"),
    DEFAULT_STANDING_INSTRUCTIONS,
  );
  const standingText = `<standing-instructions>\n${standingRaw}\n</standing-instructions>`;
  const roleRaw = (input.roleBody ?? DEFAULT_ROLE_BODY).trim();
  const roleText = `<role>\n${roleRaw}\n</role>`;

  const sections: ContextPreviewSection[] = [
    { name: "core", tokens: estimateTokens(coreText), cacheable: true },
    { name: "repl-primer", tokens: estimateTokens(primerText), cacheable: true },
    { name: "memory-policy", tokens: estimateTokens(memPolicyText), cacheable: true },
    {
      name: "standing-instructions",
      tokens: estimateTokens(standingText),
      cacheable: true,
    },
    { name: "role", tokens: estimateTokens(roleText), cacheable: true },
  ];

  const notesText = formatHarnessNotes(input.tier1OverlayNotes ?? []);
  if (notesText) {
    sections.push({
      name: "prompt-addenda",
      tokens: estimateTokens(notesText),
      cacheable: false,
    });
  }

  const goalText = formatActiveGoal(input.activeGoal, input.goalStatus);
  if (goalText) {
    sections.push({
      name: "goal-state",
      tokens: estimateTokens(goalText),
      cacheable: false,
    });
  }

  if (input.instructions && input.instructions.trim().length > 0) {
    const instrText = `<instructions>\n${input.instructions.trim()}\n</instructions>`;
    sections.push({
      name: "instructions",
      tokens: estimateTokens(instrText),
      cacheable: false,
    });
  }

  let cacheBoundarySectionIndex = -1;
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (sec && sec.cacheable) {
      cacheBoundarySectionIndex = i;
    } else {
      break;
    }
  }

  const totalTokens = sections.reduce((sum, s) => sum + s.tokens, 0);

  return {
    conversationId: input.conversationId,
    sections,
    cacheBoundarySectionIndex,
    totalTokens,
  };
}
