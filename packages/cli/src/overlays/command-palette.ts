import { BUILTIN_THEME_NAMES } from "../theme/defaults.js";
import {
  MODEL_THINKING_LEVELS,
  type AutocompleteIndex,
} from "@harsi/core";
import { scoreFuzzyCandidate } from "../components/autocomplete.js";
import type { TuiSlotRegistry } from "../slots/registry.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth } from "../tui-adapter.js";
import { SingleLineTextInputAdapter } from "./menu-input-adapter.js";
import {
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isTabKey,
  isUpKey,
  popLastCodePoint,
  renderBoxedFrame,
  type OverlayLifecycleComponent,
} from "./overlay-frame.js";

export type CommandPaletteCategory =
  | "command"
  | "workflow"
  | "skill"
  | "role"
  | "model"
  | "arg"
  | "custom";

export interface CommandPaletteItem {
  readonly id: string;
  readonly label: string;
  readonly category: CommandPaletteCategory;
  readonly description?: string;
  readonly executeValue: string;
  readonly tabCompleteValue?: string;
}

export interface CommandPaletteOverlayOptions {
  readonly theme: ResolvedTheme;
  readonly index?: AutocompleteIndex;
  readonly models?: readonly string[];
  readonly slots?: TuiSlotRegistry;
  readonly items?: readonly CommandPaletteItem[];
  readonly maxVisible?: number;
  readonly initialQuery?: string;
  readonly onExecute?: (item: CommandPaletteItem) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly onInvalidate?: () => void;
}

const DEFAULT_PALETTE_COMMANDS: readonly {
  readonly label: string;
  readonly description: string;
}[] = [
  { label: "/editor", description: "Edit prompt in external editor" },
  { label: "/copy", description: "Copy latest assistant reply" },
  { label: "/export", description: "Export transcript to Markdown" },
  { label: "/new", description: "Start a new session" },
  { label: "/undo", description: "Rewind the last turn" },
  { label: "/clear", description: "Start a new session" },
  { label: "/sessions", description: "Switch sessions" },
  { label: "/model", description: "Switch active model" },
  {
    label: "/reasoning",
    description: "Set reasoning effort (off|minimal|low|medium|high|xhigh|max)",
  },
  { label: "/role", description: "Switch active role" },
  { label: "/custom-provider", description: "Open custom providers drawer" },
  { label: "/skills", description: "Manage or preview skills" },
  { label: "/agents", description: "Open live subagents inspector" },
  { label: "/subagents", description: "Manage or inspect active subagents" },
  { label: "/workflow", description: "Open workflow Gantt inspector" },
  { label: "/workflows", description: "Open workflow Gantt inspector" },
  { label: "/wf", description: "Open workflow Gantt inspector (alias)" },
  { label: "/steer", description: "Steer the currently running agent mid-turn" },
  { label: "/queue", description: "Queue a follow-up prompt (/queue list|clear|<msg>)" },
  { label: "/editor", description: "Edit the prompt in an external editor" },
  { label: "/copy", description: "Copy latest assistant reply" },
  { label: "/export", description: "Export transcript to Markdown" },
  { label: "/sim", description: "Inspect SIM ledger records" },
  { label: "/theme", description: "Switch TUI color theme" },
  { label: "/themes", description: "Preview color themes" },
  { label: "/help", description: "Show keybindings and commands" },
  { label: "/goal", description: "View or update active goal" },
  { label: "/refine", description: "Run fast-loop harness refinement" },
  { label: "/harness", description: "Inspect diff or undo last harness edit" },
  { label: "/harness diff", description: "Inspect harness diff" },
  { label: "/harness undo", description: "Undo last harness edit" },
  { label: "/pause-rsi", description: "Pause autonomous RSI edits" },
  { label: "/resume-rsi", description: "Resume autonomous RSI edits" },
  { label: "/preview-context", description: "Preview compiled context" },
  { label: "/heartbeat", description: "Trigger autonomous heartbeat" },
  { label: "/autonomous", description: "Configure autonomous loop" },
  { label: "/doctor", description: "Run diagnostics check" },
  { label: "/login", description: "OAuth provider login" },
  { label: "/logout", description: "OAuth provider logout" },
];

const COMMANDS_ACCEPTING_ARGS = new Set<string>([
  "/export",
  "/reasoning",
  "/model",
  "/role",
  "/skills",
  "/workflow",
  "/wf",
  "/theme",
  "/harness",
  "/goal",
  "/refine",
  "/autonomous",
  "/heartbeat",
  "/login",
  "/logout",
  "/compact",
]);

const SKILLS_SUBCOMMANDS: readonly {
  readonly name: string;
  readonly description: string;
  readonly takesSkillArg: boolean;
}[] = [
  { name: "list", description: "List discovered skills", takesSkillArg: false },
  {
    name: "preview",
    description: "Preview a skill's SKILL.md content",
    takesSkillArg: true,
  },
  { name: "enable", description: "Enable a skill", takesSkillArg: true },
  { name: "disable", description: "Disable a skill", takesSkillArg: true },
  { name: "create", description: "Create a new skill", takesSkillArg: true },
  { name: "remove", description: "Remove a harness skill", takesSkillArg: true },
];

const HARNESS_SUBCOMMANDS: readonly {
  readonly name: string;
  readonly description: string;
}[] = [
  { name: "diff", description: "Inspect uncommitted harness diff" },
  { name: "undo", description: "Undo last harness edit" },
];

const BUILTIN_THEMES = BUILTIN_THEME_NAMES.map((name) => ({ name, description: "Color theme" }));

const CATEGORY_BADGES: Record<CommandPaletteCategory, string> = {
  command: "[cmd]",
  workflow: "[wf]",
  skill: "[skill]",
  role: "[role]",
  model: "[model]",
  arg: "[arg]",
  custom: "[custom]",
};

export function buildCommandPaletteItems(options: {
  readonly index?: AutocompleteIndex;
  readonly models?: readonly string[];
  readonly slots?: TuiSlotRegistry;
  readonly extraItems?: readonly CommandPaletteItem[];
}): CommandPaletteItem[] {
  const seen = new Set<string>();
  const out: CommandPaletteItem[] = [];

  const pushUnique = (item: CommandPaletteItem): void => {
    const key = `${item.category}:${item.id}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(item);
  };

  for (const cmd of DEFAULT_PALETTE_COMMANDS) {
    pushUnique({
      id: cmd.label,
      label: cmd.label,
      category: "command",
      description: cmd.description,
      executeValue: cmd.label,
    });
  }

  for (const cmd of options.index?.commands ?? []) {
    const normalized = cmd.startsWith("/") ? cmd : `/${cmd}`;
    pushUnique({
      id: normalized,
      label: normalized,
      category: "command",
      executeValue: normalized,
    });
  }

  for (const wf of options.index?.workflows ?? []) {
    pushUnique({
      id: wf,
      label: wf,
      category: "workflow",
      description: `Run workflow ${wf}`,
      executeValue: wf.startsWith("/") ? wf : `/workflow ${wf}`,
    });
  }

  for (const skill of options.index?.skills ?? []) {
    const token = skill.startsWith("/skill:") ? skill : `/skill:${skill}`;
    pushUnique({
      id: skill,
      label: token,
      category: "skill",
      description: `Insert or invoke skill ${skill}`,
      executeValue: token,
    });
  }

  for (const role of options.index?.roles ?? []) {
    pushUnique({
      id: role,
      label: `/role ${role}`,
      category: "role",
      description: `Switch role to ${role}`,
      executeValue: `/role ${role}`,
    });
  }

  for (const model of options.models ?? []) {
    pushUnique({
      id: model,
      label: `/model ${model}`,
      category: "model",
      description: `Switch model to ${model}`,
      executeValue: `/model ${model}`,
    });
  }

  if (options.slots) {
    for (const slotCmd of options.slots.getSlashCommands()) {
      const name = slotCmd.name.startsWith("/")
        ? slotCmd.name
        : `/${slotCmd.name}`;
      pushUnique({
        id: name,
        label: name,
        category: "custom",
        description: slotCmd.description ?? "Custom slot command",
        executeValue: name,
      });
    }
  }

  for (const item of options.extraItems ?? []) {
    pushUnique(item);
  }

  return out;
}

/**
 * Interactive fuzzy command palette (`Ctrl+P`).
 */
export class CommandPaletteOverlay implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private readonly maxVisible: number;
  private readonly onExecute?: (item: CommandPaletteItem) => void | Promise<void>;
  private readonly onClose?: () => void;
  private readonly onInvalidate?: () => void;

  private index?: AutocompleteIndex;
  private models: string[];
  private items: CommandPaletteItem[];
  private filtered: CommandPaletteItem[] = [];
  private query: string;
  private selectedIndex = 0;
  private activeStageHint?: string;
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    onAppendText: (text) => this.appendQueryText(text),
    onBackspace: () => this.backspaceQueryText(),
    onKey: (key) => this.handleKeyInput(key),
  });

  constructor(options: CommandPaletteOverlayOptions) {
    this.theme = options.theme;
    this.maxVisible = Math.max(3, options.maxVisible ?? 10);
    this.onExecute = options.onExecute;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    this.query = options.initialQuery ?? "";
    this.index = options.index;
    this.models = [...(options.models ?? [])];
    this.items = options.items
      ? [...options.items]
      : buildCommandPaletteItems({
          ...(options.index ? { index: options.index } : {}),
          ...(options.models ? { models: options.models } : {}),
          ...(options.slots ? { slots: options.slots } : {}),
        });
    this.refilter();
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
    this.invalidate();
  }

  setItems(items: readonly CommandPaletteItem[]): void {
    this.items = [...items];
    this.refilter();
    this.invalidate();
  }

  setModels(models: readonly string[]): void {
    this.models = [...models];
    this.refilter();
    this.invalidate();
  }

  getQuery(): string {
    return this.query;
  }

  getItems(): readonly CommandPaletteItem[] {
    return this.items;
  }

  getFilteredItems(): readonly CommandPaletteItem[] {
    return this.filtered;
  }

  getSelectedItem(): CommandPaletteItem | undefined {
    return this.filtered[this.selectedIndex];
  }

  handleEscape(): boolean {
    return false;
  }

  dispose(): void {
    this.inputAdapter.dispose();
  }

  flushPendingInput(): void {
    this.inputAdapter.flush();
  }

  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }

  private appendQueryText(text: string): void {
    this.query += text;
    this.refilter();
    this.invalidate();
  }

  private backspaceQueryText(): void {
    if (this.query.length > 0) {
      this.query = popLastCodePoint(this.query);
      this.refilter();
      this.invalidate();
    }
  }

  private handleKeyInput(data: string): void {
    if (isEscapeKey(data)) {
      this.onClose?.();
      return;
    }

    if (isUpKey(data)) {
      if (this.filtered.length > 0) {
        this.selectedIndex =
          this.selectedIndex === 0
            ? this.filtered.length - 1
            : this.selectedIndex - 1;
        this.invalidate();
      }
      return;
    }

    if (isDownKey(data)) {
      if (this.filtered.length > 0) {
        this.selectedIndex =
          this.selectedIndex >= this.filtered.length - 1
            ? 0
            : this.selectedIndex + 1;
        this.invalidate();
      }
      return;
    }

    if (isTabKey(data)) {
      const selected = this.getSelectedItem();
      if (selected) {
        this.applyTabCompletion(selected);
      }
      return;
    }

    if (isEnterKey(data)) {
      const toRun = this.resolveEnterExecution();
      this.onClose?.();
      if (toRun) {
        void this.onExecute?.(toRun);
      }
    }
  }

  invalidate(): void {
    this.onInvalidate?.();
  }

  render(width: number): string[] {
    const innerWidth = Math.max(16, width - 4);
    const bodyLines: string[] = [];

    const searchPrompt = `${this.theme.fg("replCardAccent", "> ")}${this.query}${this.theme.fg("replCardAccent", "▌")}`;
    bodyLines.push(searchPrompt);
    bodyLines.push(this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 72))));

    if (this.filtered.length === 0) {
      const trimmed = this.query.trim();
      const emptyMsg = trimmed.startsWith("/")
        ? `  Press Enter to run: ${trimmed}`
        : `  No matching entries for "${this.query}"`;
      bodyLines.push(this.theme.fg("footerText", emptyMsg));
    } else {
      const start = Math.max(
        0,
        Math.min(
          this.selectedIndex - Math.floor(this.maxVisible / 2),
          Math.max(0, this.filtered.length - this.maxVisible),
        ),
      );
      const end = Math.min(this.filtered.length, start + this.maxVisible);

      for (let i = start; i < end; i++) {
        const item = this.filtered[i];
        if (!item) {
          continue;
        }
        const selected = i === this.selectedIndex;
        const prefix = selected
          ? this.theme.fg("replCardAccent", "❯ ")
          : "  ";
        const badge = CATEGORY_BADGES[item.category];
        const styledBadge =
          item.category === "custom" || item.category === "arg"
            ? this.theme.fg("badgeSmall", badge)
            : this.theme.fg("footerText", badge);
        const label = selected
          ? this.theme.fg("replCardAccent", item.label, { bold: true })
          : item.label;
        const desc = item.description
          ? ` ${this.theme.fg("footerText", `— ${item.description}`)}`
          : "";
        bodyLines.push(
          truncateToWidth(`${prefix}${styledBadge} ${label}${desc}`, innerWidth),
        );
      }

      if (this.filtered.length > this.maxVisible) {
        bodyLines.push(
          this.theme.fg(
            "footerText",
            `  (${this.selectedIndex + 1}/${this.filtered.length} matches)`,
          ),
        );
      }
    }

    const subtitle =
      this.activeStageHint ??
      `${this.filtered.length} items · fuzzy search commands, workflows, skills, roles, models, slots`;

    return renderBoxedFrame({
      title: "Command Palette [Ctrl+P]",
      subtitle,
      bodyLines,
      footerHint:
        "Type to filter · Tab complete arg · ↑/↓ navigate · Enter run · Esc close",
      width,
      theme: this.theme,
      borderRole: "overlayBorder",
    });
  }

  private applyTabCompletion(selected: CommandPaletteItem): void {
    let nextQuery = selected.tabCompleteValue ?? selected.executeValue;
    const trimmed = nextQuery.trim();
    if (
      selected.tabCompleteValue === undefined &&
      (COMMANDS_ACCEPTING_ARGS.has(trimmed) ||
        trimmed.startsWith("/skill:") ||
        trimmed.endsWith("->"))
    ) {
      nextQuery = `${trimmed} `;
    }
    this.query = nextQuery;
    this.refilter();
    this.invalidate();
  }

  private resolveEnterExecution(): CommandPaletteItem | undefined {
    const selected = this.getSelectedItem();
    const trimmed = this.query.trim();
    if (selected) {
      // If the user composed a free-text command/skill beyond the selected item's executeValue
      // (e.g., `/skill:foo build a dashboard`), run the full composed query.
      if (
        trimmed.startsWith("/") &&
        trimmed.includes(" ") &&
        !selected.executeValue.toLowerCase().startsWith(trimmed.toLowerCase()) &&
        selected.id === "__run_composed__"
      ) {
        return {
          id: trimmed,
          label: trimmed,
          category: trimmed.startsWith("/skill:") ? "skill" : "command",
          executeValue: trimmed,
        };
      }
      return selected;
    }
    if (trimmed.startsWith("/")) {
      return {
        id: trimmed,
        label: trimmed,
        category: trimmed.startsWith("/skill:") ? "skill" : "command",
        executeValue: trimmed,
      };
    }
    return undefined;
  }

  private getKnownSkills(): readonly string[] {
    if (this.index?.skills && this.index.skills.length > 0) {
      return this.index.skills;
    }
    return this.items
      .filter((item) => item.category === "skill")
      .map((item) => item.id.replace(/^\/skill:/, ""));
  }

  private getKnownRoles(): readonly string[] {
    if (this.index?.roles && this.index.roles.length > 0) {
      return this.index.roles;
    }
    return this.items
      .filter((item) => item.category === "role")
      .map((item) => item.id);
  }

  private getKnownWorkflows(): readonly string[] {
    if (this.index?.workflows && this.index.workflows.length > 0) {
      return this.index.workflows;
    }
    return this.items
      .filter((item) => item.category === "workflow")
      .map((item) => item.id);
  }

  private getKnownModels(): readonly string[] {
    if (this.models.length > 0) {
      return this.models;
    }
    return this.items
      .filter((item) => item.category === "model")
      .map((item) => item.id);
  }

  private resolveArgumentStage(): {
    readonly hint: string;
    readonly partial: string;
    readonly candidates: CommandPaletteItem[];
  } | null {
    const raw = this.query;
    const trimmedStart = raw.trimStart();
    if (!trimmedStart.startsWith("/")) {
      return null;
    }
    const spaceIdx = trimmedStart.indexOf(" ");
    if (spaceIdx === -1) {
      return null;
    }

    const head = trimmedStart.slice(0, spaceIdx);
    const lowerHead = head.toLowerCase();
    const rest = trimmedStart.slice(spaceIdx + 1);

    // Skill pipeline chaining: `/skill:foo -> <next-skill>`
    if (lowerHead.startsWith("/skill:")) {
      const arrowIdx = trimmedStart.lastIndexOf("->");
      if (arrowIdx !== -1) {
        const afterArrow = trimmedStart.slice(arrowIdx + 2);
        const partial = afterArrow.trimStart();
        if (!partial.includes(" ")) {
          const prefix = trimmedStart.slice(0, arrowIdx + 2);
          const skills = this.getKnownSkills();
          const candidates: CommandPaletteItem[] = skills.map((slug) => {
            const token = slug.startsWith("/skill:") ? slug : `/skill:${slug}`;
            const full = `${prefix} ${token}`;
            return {
              id: `chain:${slug}`,
              label: token,
              category: "skill",
              description: `Chain skill ${slug}`,
              executeValue: full,
              tabCompleteValue: `${full} `,
            };
          });
          return {
            hint: `Chain next skill after ${head} -> · Tab complete · Enter run`,
            partial,
            candidates,
          };
        }
      }

      // Composing prompt or chaining after `/skill:<slug> `
      const trimmedFull = trimmedStart.trim();
      const candidates: CommandPaletteItem[] = [];
      if (rest.trim().length > 0) {
        candidates.push({
          id: "__run_composed__",
          label: trimmedFull,
          category: "skill",
          description: "Run composed skill prompt",
          executeValue: trimmedFull,
          tabCompleteValue: trimmedFull,
        });
      }
      if (rest.trim().length === 0 || rest.trim().startsWith("-")) {
        const baseForChain = trimmedFull.replace(/\s*-+$/, "").trim();
        const chainVal = `${baseForChain} -> `;
        candidates.push({
          id: "skill-chain-arrow",
          label: "-> (chain another skill)",
          category: "arg",
          description: "Chain into another /skill:<slug> pipeline",
          executeValue: baseForChain,
          tabCompleteValue: chainVal,
        });
      }
      return {
        hint: `Composing ${head} · type prompt or Tab '->' to chain · Enter run`,
        partial: "",
        candidates,
      };
    }

    if (lowerHead === "/reasoning") {
      const partial = rest.trimStart();
      if (!partial.includes(" ")) {
        const candidates: CommandPaletteItem[] = MODEL_THINKING_LEVELS.map(
          (level) => ({
            id: `reasoning:${level}`,
            label: level,
            category: "arg",
            description: `Set reasoning effort to ${level}`,
            executeValue: `/reasoning ${level}`,
            tabCompleteValue: `/reasoning ${level}`,
          }),
        );
        return {
          hint: "Argument options for /reasoning · Tab complete · Enter run",
          partial,
          candidates,
        };
      }
    }

    if (lowerHead === "/model") {
      const partial = rest.trimStart();
      if (!partial.includes(" ")) {
        const candidates: CommandPaletteItem[] = this.getKnownModels().map(
          (modelId) => ({
            id: `model-arg:${modelId}`,
            label: modelId,
            category: "model",
            description: `Switch model to ${modelId}`,
            executeValue: `/model ${modelId}`,
            tabCompleteValue: `/model ${modelId}`,
          }),
        );
        return {
          hint: "Argument options for /model · Tab complete · Enter run",
          partial,
          candidates,
        };
      }
    }

    if (lowerHead === "/role") {
      const partial = rest.trimStart();
      if (!partial.includes(" ")) {
        const candidates: CommandPaletteItem[] = this.getKnownRoles().map(
          (role) => ({
            id: `role-arg:${role}`,
            label: role,
            category: "role",
            description: `Switch role to ${role}`,
            executeValue: `/role ${role}`,
            tabCompleteValue: `/role ${role}`,
          }),
        );
        return {
          hint: "Argument options for /role · Tab complete · Enter run",
          partial,
          candidates,
        };
      }
    }

    if (lowerHead === "/workflow" || lowerHead === "/wf") {
      const partial = rest.trimStart();
      if (!partial.includes(" ")) {
        const candidates: CommandPaletteItem[] = this.getKnownWorkflows().map(
          (wf) => ({
            id: `wf-arg:${wf}`,
            label: wf,
            category: "workflow",
            description: `Run workflow ${wf}`,
            executeValue: `${head} ${wf}`,
            tabCompleteValue: `${head} ${wf}`,
          }),
        );
        return {
          hint: `Argument options for ${head} · Tab complete · Enter run`,
          partial,
          candidates,
        };
      }
    }

    if (lowerHead === "/theme") {
      const partial = rest.trimStart();
      if (!partial.includes(" ")) {
        const candidates: CommandPaletteItem[] = BUILTIN_THEMES.map((t) => ({
          id: `theme-arg:${t.name}`,
          label: t.name,
          category: "arg",
          description: t.description,
          executeValue: `/theme ${t.name}`,
          tabCompleteValue: `/theme ${t.name}`,
        }));
        return {
          hint: "Argument options for /theme · Tab complete · Enter run",
          partial,
          candidates,
        };
      }
    }

    if (lowerHead === "/harness") {
      const partial = rest.trimStart();
      if (!partial.includes(" ")) {
        const candidates: CommandPaletteItem[] = HARNESS_SUBCOMMANDS.map(
          (sub) => ({
            id: `harness-arg:${sub.name}`,
            label: sub.name,
            category: "arg",
            description: sub.description,
            executeValue: `/harness ${sub.name}`,
            tabCompleteValue: `/harness ${sub.name}`,
          }),
        );
        return {
          hint: "Subcommands for /harness · Tab complete · Enter run",
          partial,
          candidates,
        };
      }
    }

    if (lowerHead === "/skills") {
      const restTrimmedStart = rest.trimStart();
      const subSpaceIdx = restTrimmedStart.indexOf(" ");
      if (subSpaceIdx === -1) {
        const candidates: CommandPaletteItem[] = SKILLS_SUBCOMMANDS.map(
          (sub) => ({
            id: `skills-sub:${sub.name}`,
            label: sub.name,
            category: "arg",
            description: sub.description,
            executeValue: `/skills ${sub.name}`,
            tabCompleteValue: sub.takesSkillArg
              ? `/skills ${sub.name} `
              : `/skills ${sub.name}`,
          }),
        );
        return {
          hint: "Subcommands for /skills · Tab complete · Enter run",
          partial: restTrimmedStart,
          candidates,
        };
      }

      const subCmd = restTrimmedStart.slice(0, subSpaceIdx).toLowerCase();
      const skillPartial = restTrimmedStart.slice(subSpaceIdx + 1).trimStart();
      if (
        (subCmd === "preview" ||
          subCmd === "enable" ||
          subCmd === "disable" ||
          subCmd === "remove") &&
        !skillPartial.includes(" ")
      ) {
        const candidates: CommandPaletteItem[] = this.getKnownSkills().map(
          (slug) => ({
            id: `skills-${subCmd}:${slug}`,
            label: slug,
            category: "skill",
            description: `${subCmd} skill ${slug}`,
            executeValue: `/skills ${subCmd} ${slug}`,
            tabCompleteValue: `/skills ${subCmd} ${slug}`,
          }),
        );
        return {
          hint: `Select skill for /skills ${subCmd} · Tab complete · Enter run`,
          partial: skillPartial,
          candidates,
        };
      }
    }

    // Free-text argument command (e.g. `/goal ship v1`, `/refine ...`)
    const trimmedFull = trimmedStart.trim();
    if (COMMANDS_ACCEPTING_ARGS.has(lowerHead)) {
      return {
        hint: `Composing ${head} · type arguments and press Enter to run`,
        partial: "",
        candidates: [
          {
            id: "__run_composed__",
            label: trimmedFull,
            category: "command",
            description: "Run composed command",
            executeValue: trimmedFull,
            tabCompleteValue: trimmedFull,
          },
        ],
      };
    }

    return null;
  }

  private refilter(): void {
    const stage = this.resolveArgumentStage();
    if (stage) {
      this.activeStageHint = stage.hint;
      const q = stage.partial.trim();
      if (!q) {
        this.filtered = [...stage.candidates];
        this.selectedIndex = 0;
        return;
      }
      this.filtered = this.scoreItems(stage.candidates, q);
      this.selectedIndex = 0;
      return;
    }

    this.activeStageHint = undefined;
    const q = this.query.trim();
    if (!q) {
      this.filtered = [...this.items];
      this.selectedIndex = 0;
      return;
    }

    this.filtered = this.scoreItems(this.items, q);
    this.selectedIndex = 0;
  }

  private scoreItems(
    source: readonly CommandPaletteItem[],
    q: string,
  ): CommandPaletteItem[] {
    const lowerQuery = q.toLowerCase();
    const scored: { readonly item: CommandPaletteItem; readonly score: number }[] = [];
    for (const item of source) {
      const haystack = item.description
        ? `${item.label} ${item.category} ${item.description}`
        : `${item.label} ${item.category}`;
      const labelBasename = item.label.startsWith("/") ? 1 : 0;
      const labelScore = scoreFuzzyCandidate(
        lowerQuery,
        item.label.toLowerCase(),
        labelBasename,
      );
      const fullScore = scoreFuzzyCandidate(
        lowerQuery,
        haystack.toLowerCase(),
        0,
      );
      const best = Math.max(
        Number.isFinite(labelScore) ? labelScore + 25 : -1,
        Number.isFinite(fullScore) ? fullScore : -1,
      );
      if (best >= 0) {
        scored.push({ item, score: best });
      }
    }

    scored.sort(
      (a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label),
    );
    return scored.map((s) => s.item);
  }
}
