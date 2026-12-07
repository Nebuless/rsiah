import type { AutocompleteIndex } from "@harsi/core";
import { scoreFuzzyCandidate } from "../components/autocomplete.js";
import type { TuiSlotRegistry } from "../slots/registry.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth } from "../tui-adapter.js";
import {
  decodePrintableText,
  isBackspaceKey,
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isUpKey,
  renderBoxedFrame,
  type OverlayLifecycleComponent,
} from "./overlay-frame.js";

export type CommandPaletteCategory =
  | "command"
  | "workflow"
  | "skill"
  | "role"
  | "model"
  | "custom";

export interface CommandPaletteItem {
  readonly id: string;
  readonly label: string;
  readonly category: CommandPaletteCategory;
  readonly description?: string;
  readonly executeValue: string;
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
  { label: "/model", description: "Switch active model" },
  { label: "/role", description: "Switch active role" },
  { label: "/custom-provider", description: "Open custom providers drawer" },
  { label: "/skills", description: "Open skills manager drawer" },
  { label: "/goal", description: "View or update active goal" },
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

const CATEGORY_BADGES: Record<CommandPaletteCategory, string> = {
  command: "[cmd]",
  workflow: "[wf]",
  skill: "[skill]",
  role: "[role]",
  model: "[model]",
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

  private items: CommandPaletteItem[];
  private filtered: CommandPaletteItem[] = [];
  private query: string;
  private selectedIndex = 0;

  constructor(options: CommandPaletteOverlayOptions) {
    this.theme = options.theme;
    this.maxVisible = Math.max(3, options.maxVisible ?? 10);
    this.onExecute = options.onExecute;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    this.query = options.initialQuery ?? "";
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

  handleInput(data: string): void {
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

    if (isEnterKey(data)) {
      const selected = this.getSelectedItem();
      this.onClose?.();
      if (selected) {
        void this.onExecute?.(selected);
      }
      return;
    }

    if (isBackspaceKey(data)) {
      if (this.query.length > 0) {
        this.query = this.query.slice(0, -1);
        this.refilter();
        this.invalidate();
      }
      return;
    }

    const text = decodePrintableText(data);
    if (text !== undefined) {
      this.query += text;
      this.refilter();
      this.invalidate();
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
      bodyLines.push(
        this.theme.fg("footerText", `  No matching entries for "${this.query}"`),
      );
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
          item.category === "custom"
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

    return renderBoxedFrame({
      title: "Command Palette [Ctrl+P]",
      subtitle: `${this.filtered.length} items · fuzzy search commands, workflows, skills, roles, models, slots`,
      bodyLines,
      footerHint: "Type to filter · ↑/↓ navigate · Enter execute · Esc close",
      width,
      theme: this.theme,
      borderRole: "overlayBorder",
    });
  }

  private refilter(): void {
    const q = this.query.trim();
    if (!q) {
      this.filtered = [...this.items];
      this.selectedIndex = 0;
      return;
    }

    const lowerQuery = q.toLowerCase();
    const scored: { readonly item: CommandPaletteItem; readonly score: number }[] = [];
    for (const item of this.items) {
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

    scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
    this.filtered = scored.map((s) => s.item);
    this.selectedIndex = 0;
  }
}
