import { BUILTIN_SLASH_COMMANDS } from "../commands/parser.js";
import { BUILTIN_THEME_NAMES } from "../theme/defaults.js";
import type { AutocompleteIndex } from "@harsi/core";
import type { TuiSlotRegistry } from "../slots/registry.js";
import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "../tui-adapter.js";

export type SkillScope = "G" | "P" | "S";

export type AutocompleteSourceKind =
  | "cmd"
  | "wf"
  | "skill"
  | "file"
  | "role"
  | "mem"
  | "arg";

export interface HarsiAutocompleteItem extends AutocompleteItem {
  readonly badge: string;
  readonly source: AutocompleteSourceKind;
  readonly score: number;
}

export interface AutocompleteQueryResult {
  readonly items: readonly HarsiAutocompleteItem[];
  readonly prefix: string;
  readonly tokenStartCol: number;
  readonly kind: "slash" | "file" | "role" | "memory" | "argument";
}

export interface AutocompleteEngineOptions {
  readonly index?: AutocompleteIndex;
  readonly slots?: TuiSlotRegistry;
  readonly skillScopes?: Readonly<Record<string, SkillScope>>;
  readonly models?: readonly string[];
  readonly simRootCauses?: readonly string[];
  readonly maxResults?: number;
}

interface IndexedEntry {
  readonly value: string;
  readonly lower: string;
  readonly basenameStart: number;
  readonly mask: number;
  readonly source: AutocompleteSourceKind;
  readonly badge: string;
  readonly label: string;
  readonly description?: string;
}

const DEFAULT_MAX_RESULTS = 60;

const DEFAULT_FALLBACK_MODELS: readonly string[] = [
  "claude-sonnet-4",
  "claude-opus-4",
  "gpt-5",
  "gpt-5-mini",
  "gemini-2.5-pro",
];

const HARNESS_SUBCOMMAND_ARGS: readonly { readonly value: string; readonly description: string }[] = [
  { value: "diff", description: "[arg] Inspect uncommitted harness diff" },
  { value: "undo", description: "[arg] Undo last harness edit" },
];

const QUEUE_SUBCOMMAND_ARGS: readonly { readonly value: string; readonly description: string }[] = [
  { value: "list", description: "[arg] Show queued follow-up prompts" },
  { value: "clear", description: "[arg] Withdraw all queued prompts" },
];

const SKILLS_SUBCOMMAND_ARGS: readonly { readonly value: string; readonly description: string }[] = [
  { value: "list", description: "[arg] List discovered skills" },
  { value: "preview", description: "[arg] Preview a skill's SKILL.md content" },
  { value: "enable", description: "[arg] Enable a skill" },
  { value: "disable", description: "[arg] Disable a skill" },
  { value: "create", description: "[arg] Create a new skill" },
  { value: "remove", description: "[arg] Remove a harness skill" },
];

const THEME_NAME_ARGS = BUILTIN_THEME_NAMES.map((value) => ({ value, description: "[arg] Color theme" }));

const HARNESS_UNDO_ARGS: readonly { readonly value: string; readonly description: string }[] = [
  { value: "--log-to-sim", description: "[arg] Record reverted edit to SIM ledger" },
  { value: "--no-log-to-sim", description: "[arg] Revert without SIM log entry" },
  { value: "--dry-run", description: "[arg] Preview revert target without modifying files" },
];

const REASONING_LEVEL_ARGS: readonly { readonly value: string; readonly description: string }[] = [
  { value: "off", description: "[reasoning] Disable explicit reasoning effort" },
  { value: "minimal", description: "[reasoning] Minimal thinking effort" },
  { value: "low", description: "[reasoning] Low reasoning effort (fast)" },
  { value: "medium", description: "[reasoning] Medium reasoning effort (balanced)" },
  { value: "high", description: "[reasoning] High reasoning effort (thorough)" },
  { value: "xhigh", description: "[reasoning] Extra-high reasoning effort (when model supports it)" },
  { value: "max", description: "[reasoning] Maximum reasoning effort (when model supports it)" },
];

/**
 * Compute a compact 32-bit ASCII character presence bitmask for O(1) rejection
 * during 5,000+ entry fuzzy sweeps.
 * Bits 0..25: 'a'..'z' (lowercased)
 * Bit 26: '0'..'9'
 * Bit 27: '/'
 * Bit 28: '.'
 * Bit 29: '-' or '_'
 * Bit 30: ':'
 */
function computeCharMask(lower: string): number {
  let mask = 0;
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      mask |= 1 << (code - 97);
    } else if (code >= 48 && code <= 57) {
      mask |= 1 << 26;
    } else if (code === 47) {
      mask |= 1 << 27;
    } else if (code === 46) {
      mask |= 1 << 28;
    } else if (code === 45 || code === 95) {
      mask |= 1 << 29;
    } else if (code === 58) {
      mask |= 1 << 30;
    }
  }
  return mask;
}

/**
 * Zero-allocation subsequence fuzzy scorer tuned for file paths, commands,
 * skills, roles, and Engram topic keys. Returns -Infinity when `lowerQuery`
 * is not an ordered subsequence of `lowerTarget`.
 */
export function scoreFuzzyCandidate(
  lowerQuery: string,
  lowerTarget: string,
  basenameStart: number,
): number {
  const qLen = lowerQuery.length;
  const tLen = lowerTarget.length;
  if (qLen === 0) {
    return 1000 - tLen * 0.01;
  }
  if (qLen > tLen) {
    return Number.NEGATIVE_INFINITY;
  }

  // Fast exact / prefix checks on full target and basename.
  if (lowerTarget === lowerQuery) {
    return 10_000;
  }
  if (lowerTarget.startsWith(lowerQuery)) {
    return 5_000 - tLen * 0.05;
  }
  if (basenameStart > 0 && lowerTarget.startsWith(lowerQuery, basenameStart)) {
    return 6_000 - tLen * 0.05;
  }

  let qi = 0;
  let score = 0;
  let prevMatchIdx = -2;
  let firstMatchIdx = -1;

  for (let ti = 0; ti < tLen && qi < qLen; ti += 1) {
    if (lowerTarget.charCodeAt(ti) === lowerQuery.charCodeAt(qi)) {
      if (firstMatchIdx === -1) {
        firstMatchIdx = ti;
      }
      let charScore = 10;
      if (ti === prevMatchIdx + 1) {
        charScore += 28;
      }
      if (ti === basenameStart) {
        charScore += 36;
      } else if (ti > 0) {
        const prevCode = lowerTarget.charCodeAt(ti - 1);
        if (prevCode === 47 || prevCode === 46 || prevCode === 45 || prevCode === 95 || prevCode === 58) {
          charScore += 22;
        }
      }
      if (ti >= basenameStart) {
        charScore += 8;
      }
      score += charScore;
      prevMatchIdx = ti;
      qi += 1;
    }
  }

  if (qi < qLen) {
    return Number.NEGATIVE_INFINITY;
  }

  // Prefer tighter spans and shorter targets.
  const spanPenalty = (prevMatchIdx - firstMatchIdx - qLen) * 0.5;
  const lengthPenalty = tLen * 0.1;
  return score - spanPenalty - lengthPenalty;
}

function buildIndexedEntry(
  value: string,
  source: AutocompleteSourceKind,
  badge: string,
  label: string = value,
  description?: string,
): IndexedEntry {
  const lower = value.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const colonIdx = lower.lastIndexOf(":");
  const basenameStart = Math.max(slashIdx + 1, colonIdx + 1, 0);
  return {
    value,
    lower,
    basenameStart,
    mask: computeCharMask(lower),
    source,
    badge,
    label,
    ...(description !== undefined ? { description } : {}),
  };
}

function parseTokenAtCursor(textBeforeCursor: string): {
  readonly token: string;
  readonly tokenStartCol: number;
} {
  let idx = textBeforeCursor.length;
  while (idx > 0) {
    const ch = textBeforeCursor.charCodeAt(idx - 1);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      break;
    }
    idx -= 1;
  }
  return {
    token: textBeforeCursor.slice(idx),
    tokenStartCol: idx,
  };
}

function formatBadgeDescription(badge: string, extra?: string): string {
  return extra && extra.length > 0 ? `[${badge}] ${extra}` : `[${badge}]`;
}

/**
 * High-speed (< 15 ms on 5,000+ workspace files) multi-source fuzzy autocomplete
 * engine implementing `pi-tui`'s `AutocompleteProvider` contract.
 */
export class AutocompleteEngine implements AutocompleteProvider {
  readonly triggerCharacters: string[] = ["@", "#", "$"];

  private index: AutocompleteIndex;
  private readonly slots: TuiSlotRegistry | undefined;
  private skillScopes: Readonly<Record<string, SkillScope>>;
  private models: readonly string[];
  private simRootCauses: readonly string[];
  private readonly maxResults: number;

  private slashEntries: IndexedEntry[] = [];
  private fileEntries: IndexedEntry[] = [];
  private roleEntries: IndexedEntry[] = [];
  private memoryEntries: IndexedEntry[] = [];

  constructor(options: AutocompleteEngineOptions = {}) {
    this.index = options.index ?? {
      commands: [],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    };
    this.slots = options.slots;
    this.skillScopes = options.skillScopes ?? {};
    this.models = options.models ?? DEFAULT_FALLBACK_MODELS;
    this.simRootCauses = options.simRootCauses ?? [];
    this.maxResults = Math.max(1, options.maxResults ?? DEFAULT_MAX_RESULTS);
    this.rebuildIndex();
  }

  getIndex(): AutocompleteIndex {
    return this.index;
  }

  getSkillScopes(): Readonly<Record<string, SkillScope>> {
    return this.skillScopes;
  }

  setIndex(
    index: AutocompleteIndex,
    extra?: {
      readonly skillScopes?: Readonly<Record<string, SkillScope>>;
      readonly models?: readonly string[];
      readonly simRootCauses?: readonly string[];
    },
  ): void {
    this.index = index;
    if (extra?.skillScopes !== undefined) {
      this.skillScopes = extra.skillScopes;
    }
    if (extra?.models !== undefined) {
      this.models = extra.models;
    }
    if (extra?.simRootCauses !== undefined) {
      this.simRootCauses = extra.simRootCauses;
    }
    this.rebuildIndex();
  }

  setModels(models: readonly string[]): void {
    this.models = models;
  }

  setSimRootCauses(rootCauses: readonly string[]): void {
    this.simRootCauses = rootCauses;
  }

  rebuildIndex(): void {
    const slash: IndexedEntry[] = [];
    const seenSlash = new Set<string>();

    const builtinDescriptions = new Map<string, string>(
      BUILTIN_SLASH_COMMANDS.filter((def) => def.name !== "/skill:<slug>").map((def) => [
        def.name,
        def.description,
      ]),
    );
    const builtinCommandNames = BUILTIN_SLASH_COMMANDS.filter(
      (def) => def.name !== "/skill:<slug>",
    ).map((def) => def.name);

    const commandSources =
      this.index.commands.length > 0 ? this.index.commands : builtinCommandNames;

    for (const rawCmd of commandSources) {
      const normalized = rawCmd.startsWith("/") ? rawCmd : `/${rawCmd}`;
      if (seenSlash.has(normalized)) {
        continue;
      }
      seenSlash.add(normalized);
      const desc = builtinDescriptions.get(normalized);
      slash.push(
        buildIndexedEntry(
          normalized,
          "cmd",
          "cmd",
          normalized,
          formatBadgeDescription("cmd", desc),
        ),
      );
    }

    if (this.slots) {
      for (const custom of this.slots.getSlashCommands()) {
        const normalized = custom.name.startsWith("/") ? custom.name : `/${custom.name}`;
        if (seenSlash.has(normalized)) {
          continue;
        }
        seenSlash.add(normalized);
        slash.push(
          buildIndexedEntry(
            normalized,
            "cmd",
            "cmd",
            normalized,
            formatBadgeDescription("cmd", custom.description),
          ),
        );
      }
    }

    for (const rawWf of this.index.workflows) {
      const normalized = rawWf.startsWith("/") ? rawWf : `/${rawWf}`;
      if (seenSlash.has(normalized)) {
        continue;
      }
      seenSlash.add(normalized);
      slash.push(
        buildIndexedEntry(
          normalized,
          "wf",
          "wf",
          normalized,
          formatBadgeDescription("wf"),
        ),
      );
    }

    for (const rawSkill of this.index.skills) {
      const slug = rawSkill.startsWith("/skill:")
        ? rawSkill.slice("/skill:".length)
        : rawSkill.startsWith("skill:")
          ? rawSkill.slice("skill:".length)
          : rawSkill;
      const value = `/skill:${slug}`;
      if (seenSlash.has(value)) {
        continue;
      }
      seenSlash.add(value);
      const scope: SkillScope = this.skillScopes[slug] ?? "G";
      slash.push(
        buildIndexedEntry(
          value,
          "skill",
          scope,
          value,
          formatBadgeDescription(scope, "skill"),
        ),
      );
    }

    this.slashEntries = slash;
    this.fileEntries = this.index.workspaceFiles.map((filePath) =>
      buildIndexedEntry(
        filePath,
        "file",
        "file",
        filePath,
        formatBadgeDescription("file"),
      ),
    );
    this.roleEntries = this.index.roles.map((role) =>
      buildIndexedEntry(
        role,
        "role",
        "role",
        role,
        formatBadgeDescription("role"),
      ),
    );
    this.memoryEntries = this.index.engramTopics.map((topic) =>
      buildIndexedEntry(
        topic,
        "mem",
        "mem",
        topic,
        formatBadgeDescription("mem"),
      ),
    );
  }

  /**
   * Synchronously search pre-indexed entries using bitmask pre-filtering and
   * bounded top-K selection so 5,000+ file queries stay well under 15 ms.
   */
  private searchEntries(
    entries: readonly IndexedEntry[],
    query: string,
    limit: number,
  ): HarsiAutocompleteItem[] {
    const lowerQuery = query.toLowerCase();
    const queryMask = computeCharMask(lowerQuery);
    const hasQuery = lowerQuery.length > 0;

    const topItems: HarsiAutocompleteItem[] = [];
    let minTopScore = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) {
        continue;
      }
      if (hasQuery && (entry.mask & queryMask) !== queryMask) {
        continue;
      }

      const score = scoreFuzzyCandidate(
        lowerQuery,
        entry.lower,
        entry.basenameStart,
      );
      if (score === Number.NEGATIVE_INFINITY) {
        continue;
      }
      if (topItems.length >= limit && score <= minTopScore) {
        continue;
      }

      const candidate: HarsiAutocompleteItem = {
        value: entry.value,
        label: entry.label,
        ...(entry.description !== undefined
          ? { description: entry.description }
          : {}),
        badge: entry.badge,
        source: entry.source,
        score,
      };

      // Insert into descending-sorted bounded array.
      let insertAt = topItems.length;
      for (let j = 0; j < topItems.length; j += 1) {
        const existing = topItems[j];
        if (
          existing &&
          (candidate.score > existing.score ||
            (candidate.score === existing.score &&
              candidate.value < existing.value))
        ) {
          insertAt = j;
          break;
        }
      }
      topItems.splice(insertAt, 0, candidate);
      if (topItems.length > limit) {
        topItems.pop();
      }
      if (topItems.length === limit) {
        minTopScore = topItems[limit - 1]?.score ?? Number.NEGATIVE_INFINITY;
      }
    }

    return topItems;
  }

  queryPrefix(
    prefix: string,
    limit: number = this.maxResults,
  ): readonly HarsiAutocompleteItem[] {
    if (prefix.startsWith("/")) {
      return this.searchEntries(this.slashEntries, prefix, limit);
    }
    if (prefix.startsWith("@")) {
      return this.searchEntries(this.fileEntries, prefix.slice(1), limit);
    }
    if (prefix.startsWith("#")) {
      return this.searchEntries(this.roleEntries, prefix.slice(1), limit);
    }
    if (prefix.startsWith("$")) {
      return this.searchEntries(this.memoryEntries, prefix.slice(1), limit);
    }
    return this.searchEntries(this.fileEntries, prefix, limit);
  }

  queryInput(
    textBeforeCursor: string,
    options?: { readonly force?: boolean; readonly limit?: number },
  ): AutocompleteQueryResult | null {
    const limit = options?.limit ?? this.maxResults;
    const { token, tokenStartCol } = parseTokenAtCursor(textBeforeCursor);

    if (token.startsWith("/")) {
      const items = this.searchEntries(this.slashEntries, token, limit);
      return items.length > 0
        ? { items, prefix: token, tokenStartCol, kind: "slash" }
        : null;
    }

    if (token.startsWith("@")) {
      const items = this.searchEntries(this.fileEntries, token.slice(1), limit);
      return items.length > 0
        ? { items, prefix: token, tokenStartCol, kind: "file" }
        : null;
    }

    if (token.startsWith("#")) {
      const items = this.searchEntries(this.roleEntries, token.slice(1), limit);
      return items.length > 0
        ? { items, prefix: token, tokenStartCol, kind: "role" }
        : null;
    }

    if (token.startsWith("$")) {
      const items = this.searchEntries(this.memoryEntries, token.slice(1), limit);
      return items.length > 0
        ? { items, prefix: token, tokenStartCol, kind: "memory" }
        : null;
    }

    // Contextual Tab / argument completion after a slash command + space.
    const argContext = this.resolveArgumentContext(textBeforeCursor, token, tokenStartCol, limit);
    if (argContext) {
      return argContext;
    }

    return null;
  }

  private resolveArgumentContext(
    textBeforeCursor: string,
    argPrefix: string,
    tokenStartCol: number,
    limit: number,
  ): AutocompleteQueryResult | null {
    // Find the last pipeline segment (after `->` if present) so pipeline stages also get arg completion.
    const arrowIdx = textBeforeCursor.lastIndexOf("->");
    const segment = arrowIdx >= 0 ? textBeforeCursor.slice(arrowIdx + 2) : textBeforeCursor;
    const trimmedLeft = segment.trimStart();

    // Skill pipeline chaining: `/skill:foo -> <next-skill>`
    if (arrowIdx >= 0 && !trimmedLeft.includes(" ") && !trimmedLeft.startsWith("/")) {
      const beforeArrow = textBeforeCursor.slice(0, arrowIdx).trim();
      if (beforeArrow.includes("/skill:")) {
        const skillEntries = this.index.skills.map((slug) => {
          const token = slug.startsWith("/skill:") ? slug : `/skill:${slug}`;
          const scope = this.skillScopes[slug] ?? "G";
          return buildIndexedEntry(
            token,
            "skill",
            scope,
            token,
            formatBadgeDescription(scope, `Chain skill ${slug}`),
          );
        });
        const items = this.searchEntries(skillEntries, argPrefix, limit);
        return items.length > 0
          ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
          : null;
      }
    }

    if (!trimmedLeft.startsWith("/")) {
      return null;
    }

    const beforeCurrentToken = segment.slice(0, Math.max(0, segment.length - argPrefix.length));
    const tokens = beforeCurrentToken.trim().split(/\s+/).filter(Boolean);
    const cmdToken = tokens[0];
    if (!cmdToken || !cmdToken.startsWith("/")) {
      return null;
    }

    const subToken = tokens[1];

    if (cmdToken === "/role" && tokens.length === 1) {
      const items = this.searchEntries(this.roleEntries, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    if (cmdToken === "/model" && tokens.length === 1) {
      const modelEntries = this.models.map((m) =>
        buildIndexedEntry(m, "arg", "model", m, formatBadgeDescription("model")),
      );
      const items = this.searchEntries(modelEntries, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    if (cmdToken === "/reasoning" && tokens.length === 1) {
      const levelEntries = REASONING_LEVEL_ARGS.map((item) =>
        buildIndexedEntry(item.value, "arg", "reasoning", item.value, item.description),
      );
      const items = this.searchEntries(levelEntries, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    if ((cmdToken === "/workflow" || cmdToken === "/wf") && tokens.length === 1) {
      const wfEntries = this.index.workflows.map((wf) =>
        buildIndexedEntry(wf, "arg", "wf", wf, formatBadgeDescription("wf", `Run workflow ${wf}`)),
      );
      const items = this.searchEntries(wfEntries, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    if (cmdToken === "/theme" && tokens.length === 1) {
      const themeEntries = THEME_NAME_ARGS.map((item) =>
        buildIndexedEntry(item.value, "arg", "theme", item.value, item.description),
      );
      const items = this.searchEntries(themeEntries, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    if (cmdToken === "/skills") {
      if (tokens.length === 1) {
        const subEntries = SKILLS_SUBCOMMAND_ARGS.map((item) =>
          buildIndexedEntry(item.value, "arg", "arg", item.value, item.description),
        );
        const items = this.searchEntries(subEntries, argPrefix, limit);
        return items.length > 0
          ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
          : null;
      }
      if (
        tokens.length === 2 &&
        (subToken === "preview" ||
          subToken === "enable" ||
          subToken === "disable" ||
          subToken === "remove")
      ) {
        const skillEntries = this.index.skills.map((slug) => {
          const scope = this.skillScopes[slug] ?? "G";
          return buildIndexedEntry(
            slug,
            "skill",
            scope,
            slug,
            formatBadgeDescription(scope, `${subToken} skill ${slug}`),
          );
        });
        const items = this.searchEntries(skillEntries, argPrefix, limit);
        return items.length > 0
          ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
          : null;
      }
    }

    if (cmdToken === "/queue" && tokens.length === 1) {
      const queueEntries = QUEUE_SUBCOMMAND_ARGS.map((item) =>
        buildIndexedEntry(item.value, "arg", "arg", item.value, item.description),
      );
      const items = this.searchEntries(queueEntries, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    if (cmdToken === "/harness") {
      if (tokens.length === 1) {
        const subEntries = HARNESS_SUBCOMMAND_ARGS.map((item) =>
          buildIndexedEntry(item.value, "arg", "arg", item.value, item.description),
        );
        const items = this.searchEntries(subEntries, argPrefix, limit);
        return items.length > 0
          ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
          : null;
      }
      if (subToken === "undo") {
        const undoEntries = HARNESS_UNDO_ARGS.map((item) =>
          buildIndexedEntry(item.value, "arg", "arg", item.value, item.description),
        );
        const items = this.searchEntries(undoEntries, argPrefix, limit);
        return items.length > 0
          ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
          : null;
      }
    }

    if (cmdToken === "/sim") {
      const simCandidates: IndexedEntry[] = [
        buildIndexedEntry("--root-cause", "arg", "arg", "--root-cause", "[arg] Filter SIM records by root cause"),
        ...this.simRootCauses.map((rc) =>
          buildIndexedEntry(rc, "arg", "sim", rc, formatBadgeDescription("sim", "rootCauseId")),
        ),
      ];
      const items = this.searchEntries(simCandidates, argPrefix, limit);
      return items.length > 0
        ? { items, prefix: argPrefix, tokenStartCol, kind: "argument" }
        : null;
    }

    // Delegate to custom SlashCommandSpec.getArgumentCompletions if registered.
    if (this.slots) {
      const customCmd = this.slots.getSlashCommand(cmdToken);
      if (customCmd?.getArgumentCompletions) {
        const customItems = customCmd.getArgumentCompletions(argPrefix);
        if (customItems.length > 0) {
          const mapped: HarsiAutocompleteItem[] = customItems
            .slice(0, limit)
            .map((item, idx) => ({
              ...item,
              description: item.description ?? "[arg]",
              badge: "arg",
              source: "arg",
              score: 1000 - idx,
            }));
          return {
            items: mapped,
            prefix: argPrefix,
            tokenStartCol,
            kind: "argument",
          };
        }
      }
    }

    return null;
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    const line = lines[cursorLine] ?? "";
    const beforeCursor = line.slice(0, cursorCol);
    return this.queryInput(beforeCursor, { force: true }) !== null;
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
    if (options.signal.aborted) {
      return null;
    }
    const line = lines[cursorLine] ?? "";
    const beforeCursor = line.slice(0, cursorCol);
    const result = this.queryInput(beforeCursor, {
      ...(options.force !== undefined ? { force: options.force } : {}),
    });
    if (!result) {
      return null;
    }
    return {
      items: [...result.items],
      prefix: result.prefix,
    };
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    const line = lines[cursorLine] ?? "";
    const beforeCursor = line.slice(0, cursorCol);
    const afterCursor = line.slice(cursorCol);

    const startCol = beforeCursor.endsWith(prefix)
      ? cursorCol - prefix.length
      : parseTokenAtCursor(beforeCursor).tokenStartCol;

    let inserted = item.value;
    if (prefix.startsWith("@") && !inserted.startsWith("@")) {
      inserted = `@${inserted}`;
    } else if (prefix.startsWith("#") && !inserted.startsWith("#")) {
      inserted = `#${inserted}`;
    } else if (prefix.startsWith("$") && !inserted.startsWith("$")) {
      inserted = `$${inserted}`;
    }

    const needsTrailingSpace = !afterCursor.startsWith(" ");
    const replacement = needsTrailingSpace ? `${inserted} ` : inserted;

    const updatedLine = `${line.slice(0, startCol)}${replacement}${afterCursor}`;
    const nextLines = [...lines];
    nextLines[cursorLine] = updatedLine;
    return {
      lines: nextLines,
      cursorLine,
      cursorCol: startCol + replacement.length,
    };
  }
}
