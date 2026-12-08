export type SlashCommandCategory =
  | "workflow"
  | "customization"
  | "rsi"
  | "custom";

export interface BuiltinSlashCommandDef {
  readonly name: string;
  readonly category: Exclude<SlashCommandCategory, "custom">;
  readonly description: string;
}

/**
 * Complete Section 6.3 built-in slash command catalog.
 * Note: `/skill:<slug>` is parameterized and matched by `/skill:` prefix,
 * and `/harness` dispatches `diff` and `undo` subcommands.
 */
export const BUILTIN_SLASH_COMMANDS: readonly BuiltinSlashCommandDef[] = [
  { name: "/new", category: "customization", description: "Start a new session" },
  { name: "/undo", category: "customization", description: "Rewind the last turn" },
  { name: "/clear", category: "customization", description: "Start a new session" },
  { name: "/sessions", category: "customization", description: "Switch sessions" },
  // Workflows & Agents
  { name: "/scout", category: "workflow", description: "Run single-pass scout workflow" },
  { name: "/parallel-scout", category: "workflow", description: "Run parallel scout workflow" },
  { name: "/oracle", category: "workflow", description: "Consult high-reasoning oracle workflow" },
  { name: "/council", category: "workflow", description: "Run multi-model council workflow" },
  { name: "/review", category: "workflow", description: "Run code review workflow" },
  { name: "/parallel-review", category: "workflow", description: "Run parallel multi-angle review" },
  { name: "/review-loop", category: "workflow", description: "Run iterative review-fix loop" },
  { name: "/deep-research", category: "workflow", description: "Run deep research workflow" },
  { name: "/workflow", category: "workflow", description: "Open workflow Gantt inspector" },
  { name: "/workflows", category: "workflow", description: "Open workflow Gantt inspector" },
  { name: "/wf", category: "workflow", description: "Open workflow Gantt inspector (alias)" },
  { name: "/agents", category: "workflow", description: "Open agents inspector" },
  { name: "/subagents", category: "workflow", description: "Manage or inspect active subagents" },
  { name: "/steer", category: "workflow", description: "Steer the currently running agent mid-turn" },
  { name: "/queue", category: "workflow", description: "Queue a follow-up prompt (or /queue list|clear)" },
  { name: "/editor", category: "customization", description: "Edit the prompt in an external editor" },
  { name: "/themes", category: "customization", description: "Preview color themes" },
  { name: "/theme", category: "customization", description: "Select a color theme" },
  { name: "/help", category: "customization", description: "Show keybindings and commands" },
  { name: "/copy", category: "customization", description: "Copy latest assistant reply" },
  { name: "/export", category: "customization", description: "Export transcript to Markdown" },
  // Customization & Skills
  { name: "/role", category: "customization", description: "Switch active role or open role picker" },
  { name: "/model", category: "customization", description: "Switch active model or open model picker" },
  { name: "/reasoning", category: "customization", description: "Set reasoning/thinking effort level (off|minimal|low|medium|high|xhigh|max)" },
  { name: "/custom-provider", category: "customization", description: "Manage custom providers" },
  { name: "/login", category: "customization", description: "Run OAuth login for a provider" },
  { name: "/logout", category: "customization", description: "Log out of an OAuth provider" },
  { name: "/skills", category: "customization", description: "List, install, remove, or inspect skills" },
  { name: "/skill:<slug>", category: "customization", description: "Invoke or stack a named skill" },
  // RSI, Memory & Diagnostics
  { name: "/harness diff", category: "rsi", description: "Show uncommitted harness diff" },
  { name: "/harness undo", category: "rsi", description: "Revert last harness edit" },
  { name: "/sim", category: "rsi", description: "Inspect SIM ledger records" },
  { name: "/pause-rsi", category: "rsi", description: "Pause autonomous RSI edits" },
  { name: "/resume-rsi", category: "rsi", description: "Resume autonomous RSI edits" },
  { name: "/refine", category: "rsi", description: "Run harness refinement cycle" },
  { name: "/memory-pin", category: "rsi", description: "Pin a memory item in Engram" },
  { name: "/preview-context", category: "rsi", description: "Inspect assembled context sections" },
  { name: "/goal", category: "rsi", description: "Set or inspect long-running goal" },
  { name: "/heartbeat", category: "rsi", description: "Trigger or configure heartbeat" },
  { name: "/autonomous", category: "rsi", description: "Toggle or inspect autonomous mode" },
  { name: "/compact", category: "rsi", description: "Compact conversation history" },
  { name: "/doctor", category: "rsi", description: "Run Harsi environment diagnostics" },
] as const;

const BUILTIN_SINGLE_COMMAND_MAP = new Map<string, BuiltinSlashCommandDef>(
  BUILTIN_SLASH_COMMANDS.filter(
    (def) => !def.name.includes(" ") && def.name !== "/skill:<slug>",
  ).map((def) => [def.name, def]),
);

export interface ParsedPrompt {
  readonly kind: "prompt";
  readonly roleOverride?: string;
  readonly skills: readonly string[];
  readonly fileRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly body: string;
  readonly rawInput: string;
}

export interface ParsedSlashCommand {
  readonly kind: "command";
  readonly command: string;
  readonly canonicalName: string;
  readonly category: SlashCommandCategory;
  readonly subcommand?: string;
  readonly skillSlug?: string;
  readonly args: readonly string[];
  readonly rawArgs: string;
  readonly flags: Readonly<Record<string, string | boolean>>;
  readonly rawInput: string;
}

export interface ParsedPipelineStage {
  readonly index: number;
  readonly rawInput: string;
  readonly parsed: ParsedPrompt | ParsedSlashCommand;
}

export interface ParsedPipeline {
  readonly kind: "pipeline";
  readonly stages: readonly ParsedPipelineStage[];
  readonly rawInput: string;
}

export interface ParsedEmptyInput {
  readonly kind: "empty";
  readonly rawInput: string;
}

export interface ParsedInvalidInput {
  readonly kind: "invalid";
  readonly error: string;
  readonly rawInput: string;
}

export type ParsedInput =
  | ParsedPrompt
  | ParsedSlashCommand
  | ParsedPipeline
  | ParsedEmptyInput
  | ParsedInvalidInput;

interface TokenSpan {
  readonly value: string;
  readonly quoted: boolean;
  readonly start: number;
  readonly end: number;
}

/**
 * Scan shell-like whitespace-delimited tokens while respecting single quotes,
 * double quotes, and backticks.
 */
function scanTokens(
  input: string,
): { readonly ok: true; readonly tokens: TokenSpan[] } | { readonly ok: false; readonly error: string } {
  const tokens: TokenSpan[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    while (i < len && /\s/.test(input[i] ?? "")) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    const start = i;
    let value = "";
    let quoted = false;
    let quoteChar: string | null = null;

    while (i < len) {
      const ch = input[i] ?? "";
      if (quoteChar !== null) {
        if (ch === "\\" && quoteChar === "\"" && i + 1 < len) {
          value += input[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === quoteChar) {
          quoteChar = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
      } else {
        if (/\s/.test(ch)) {
          break;
        }
        const canStartQuote = i === start || value.endsWith("=");
        if (canStartQuote && (ch === "\"" || ch === "'" || ch === "`")) {
          quoted = true;
          quoteChar = ch;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
      }
    }

    if (quoteChar !== null) {
      return {
        ok: false,
        error: `Unterminated ${quoteChar} quote in input`,
      };
    }

    tokens.push({
      value,
      quoted,
      start,
      end: i,
    });
  }

  return { ok: true, tokens };
}

/**
 * Split an input line by unquoted `->` pipeline delimiters.
 */
export function splitPipelineStages(rawInput: string): string[] {
  const stages: string[] = [];
  let current = "";
  let quoteChar: string | null = null;

  for (let i = 0; i < rawInput.length; i += 1) {
    const ch = rawInput[i] ?? "";
    if (quoteChar !== null) {
      current += ch;
      if (ch === "\\" && quoteChar === "\"" && i + 1 < rawInput.length) {
        current += rawInput[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === quoteChar) {
        quoteChar = null;
      }
      continue;
    }

    if (ch === "\"" || ch === "'" || ch === "`") {
      quoteChar = ch;
      current += ch;
      continue;
    }

    if (ch === "-" && rawInput[i + 1] === ">") {
      stages.push(current.trim());
      current = "";
      i += 1;
      continue;
    }

    current += ch;
  }

  stages.push(current.trim());
  return stages;
}

/**
 * Count pipeline stages for the EditorBar `Pipeline: N stages` preview badge.
 * Returns 0 when no unquoted `->` chain delimiter is present.
 */
export function countPipelineStages(rawInput: string): number {
  const stages = splitPipelineStages(rawInput);
  if (stages.length <= 1) {
    return 0;
  }
  return stages.length;
}

function extractPromptReferences(
  tokens: readonly TokenSpan[],
): {
  readonly fileRefs: string[];
  readonly memoryRefs: string[];
  readonly hashRole: string | undefined;
} {
  const fileRefs: string[] = [];
  const memoryRefs: string[] = [];
  let hashRole: string | undefined;

  const seenFiles = new Set<string>();
  const seenMem = new Set<string>();

  for (const tok of tokens) {
    if (tok.quoted) {
      continue;
    }
    const raw = tok.value;
    if (raw.startsWith("@") && raw.length > 1) {
      const ref = raw.slice(1).replace(/[.,;:!?)]+$/, "");
      if (ref.length > 0 && !seenFiles.has(ref)) {
        seenFiles.add(ref);
        fileRefs.push(ref);
      }
    } else if (raw.startsWith("$") && raw.length > 1) {
      const ref = raw.slice(1).replace(/[.,;:!?)]+$/, "");
      if (ref.length > 0 && !seenMem.has(ref)) {
        seenMem.add(ref);
        memoryRefs.push(ref);
      }
    } else if (raw.startsWith("#") && raw.length > 1 && hashRole === undefined) {
      const ref = raw.slice(1).replace(/[.,;:!?)]+$/, "");
      if (ref.length > 0) {
        hashRole = ref;
      }
    }
  }

  return { fileRefs, memoryRefs, hashRole };
}

function parseFlags(args: readonly string[]): Readonly<Record<string, string | boolean>> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--") || arg.length <= 2) {
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (key.length > 0) {
        flags[key] = val;
      }
      continue;
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function parsePromptWithInlineDirectives(
  rawInput: string,
  tokens: readonly TokenSpan[],
): ParsedPrompt | ParsedInvalidInput {
  let roleOverride: string | undefined;
  const skills: string[] = [];
  const seenSkills = new Set<string>();
  const bodyTokens: TokenSpan[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) {
      continue;
    }

    if (!tok.quoted && tok.value === "/role") {
      const next = tokens[i + 1];
      if (!next || next.quoted || next.value.startsWith("/")) {
        return {
          kind: "invalid",
          error: "Missing role name after '/role'",
          rawInput,
        };
      }
      roleOverride = next.value;
      i += 1;
      continue;
    }

    if (!tok.quoted && tok.value.startsWith("/skill:")) {
      const slug = tok.value.slice("/skill:".length);
      if (slug.length === 0) {
        return {
          kind: "invalid",
          error: "Missing skill slug after '/skill:'",
          rawInput,
        };
      }
      if (!seenSkills.has(slug)) {
        seenSkills.add(slug);
        skills.push(slug);
      }
      continue;
    }

    bodyTokens.push(tok);
  }

  const refs = extractPromptReferences(bodyTokens);
  if (roleOverride === undefined && refs.hashRole !== undefined) {
    roleOverride = refs.hashRole;
  }

  // Reconstruct body preserving original spacing across retained tokens.
  const body =
    bodyTokens.length === 0
      ? ""
      : bodyTokens
          .map((tok, idx) => {
            if (idx === 0) {
              return rawInput.slice(tok.start, tok.end);
            }
            const prev = bodyTokens[idx - 1];
            const gap = prev ? rawInput.slice(prev.end, tok.start) : " ";
            const normalizedGap = /\S/.test(gap) ? " " : gap;
            return `${normalizedGap}${rawInput.slice(tok.start, tok.end)}`;
          })
          .join("")
          .trim();

  return {
    kind: "prompt",
    ...(roleOverride !== undefined ? { roleOverride } : {}),
    skills,
    fileRefs: refs.fileRefs,
    memoryRefs: refs.memoryRefs,
    body,
    rawInput,
  };
}

function parseSingleStage(
  rawInput: string,
): ParsedPrompt | ParsedSlashCommand | ParsedInvalidInput {
  const trimmed = rawInput.trim();
  const scanned = scanTokens(trimmed);
  if (!scanned.ok) {
    return {
      kind: "invalid",
      error: scanned.error,
      rawInput,
    };
  }

  const tokens = scanned.tokens;
  const first = tokens[0];
  if (!first) {
    return {
      kind: "invalid",
      error: "Empty input",
      rawInput,
    };
  }

  // Non-slash prompts may still carry inline /role, /skill:<slug>, @file, #role, $mem.
  if (first.quoted || !first.value.startsWith("/")) {
    return parsePromptWithInlineDirectives(trimmed, tokens);
  }

  const head = first.value;

  // Bare `/` is malformed.
  if (head === "/") {
    return {
      kind: "invalid",
      error: "Incomplete slash command '/'",
      rawInput,
    };
  }

  // Inline /role stacking: `/role <name> ...` with additional skills or body text
  // parses as a prompt override; `/role` or `/role <name>` alone parses as a command.
  if (head === "/role") {
    if (tokens.length > 2) {
      return parsePromptWithInlineDirectives(trimmed, tokens);
    }
    const argTokens = tokens.slice(1);
    const args = argTokens.map((t) => t.value);
    const rawArgs =
      argTokens.length > 0 ? trimmed.slice(argTokens[0]?.start ?? first.end).trim() : "";
    return {
      kind: "command",
      command: "role",
      canonicalName: "/role",
      category: "customization",
      args,
      rawArgs,
      flags: parseFlags(args),
      rawInput,
    };
  }

  // `/skill:<slug>` either stacks with extra skills/body as a prompt, or executes
  // as a standalone skill slash command when invoked alone.
  if (head.startsWith("/skill:")) {
    const slug = head.slice("/skill:".length);
    if (slug.length === 0) {
      return {
        kind: "invalid",
        error: "Missing skill slug after '/skill:'",
        rawInput,
      };
    }
    if (tokens.length > 1) {
      return parsePromptWithInlineDirectives(trimmed, tokens);
    }
    return {
      kind: "command",
      command: "skill",
      canonicalName: head,
      category: "customization",
      skillSlug: slug,
      args: [],
      rawArgs: "",
      flags: {},
      rawInput,
    };
  }

  // `/harness diff` and `/harness undo` two-word built-in commands.
  if (head === "/harness") {
    const sub = tokens[1];
    if (!sub || sub.quoted || (sub.value !== "diff" && sub.value !== "undo")) {
      return {
        kind: "invalid",
        error: "Usage: /harness <diff|undo> [--log-to-sim|--no-log-to-sim]",
        rawInput,
      };
    }
    const argTokens = tokens.slice(2);
    const args = argTokens.map((t) => t.value);
    const rawArgs =
      argTokens.length > 0 ? trimmed.slice(argTokens[0]?.start ?? sub.end).trim() : "";
    return {
      kind: "command",
      command: `harness ${sub.value}`,
      canonicalName: `/harness ${sub.value}`,
      category: "rsi",
      subcommand: sub.value,
      args,
      rawArgs,
      flags: parseFlags(args),
      rawInput,
    };
  }

  const builtin = BUILTIN_SINGLE_COMMAND_MAP.get(head);
  const argTokens = tokens.slice(1);
  const args = argTokens.map((t) => t.value);
  const rawArgs =
    argTokens.length > 0 ? trimmed.slice(argTokens[0]?.start ?? first.end).trim() : "";

  return {
    kind: "command",
    command: head.slice(1),
    canonicalName: head,
    category: builtin ? builtin.category : "custom",
    args,
    rawArgs,
    flags: parseFlags(args),
    rawInput,
  };
}

/**
 * Parse raw user input into a structured command, stacked prompt, or `->` pipeline.
 */
export function parseCommandInput(rawInput: string): ParsedInput {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { kind: "empty", rawInput };
  }

  const stageStrings = splitPipelineStages(trimmed);
  if (stageStrings.length > 1) {
    const stages: ParsedPipelineStage[] = [];
    for (let idx = 0; idx < stageStrings.length; idx += 1) {
      const stageRaw = stageStrings[idx] ?? "";
      if (stageRaw.length === 0) {
        return {
          kind: "invalid",
          error: `Pipeline stage ${idx + 1} cannot be empty around '->'`,
          rawInput,
        };
      }
      const parsed = parseSingleStage(stageRaw);
      if (parsed.kind === "invalid") {
        return {
          kind: "invalid",
          error: `Stage ${idx + 1}: ${parsed.error}`,
          rawInput,
        };
      }
      stages.push({
        index: idx,
        rawInput: stageRaw,
        parsed,
      });
    }
    return {
      kind: "pipeline",
      stages,
      rawInput,
    };
  }

  return parseSingleStage(trimmed);
}
