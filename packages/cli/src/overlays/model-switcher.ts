import {
  classifyModelProfile,
  DEFAULT_HARNESS_MANIFEST,
  type HarsiHostClient,
  type ModelProfileTier,
} from "@harsi/core";
import { scoreFuzzyCandidate } from "../components/autocomplete.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth } from "../tui-adapter.js";
import { SingleLineTextInputAdapter } from "./menu-input-adapter.js";
import {
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isUpKey,
  popLastCodePoint,
  renderBoxedFrame,
  type OverlayLifecycleComponent,
} from "./overlay-frame.js";

export interface ModelSwitcherEntry {
  readonly id: string;
  readonly provider: string;
  readonly alias?: string;
  readonly profile: ModelProfileTier;
  readonly contextWindow?: number;
  readonly costInput?: number;
  readonly costOutput?: number;
  readonly isCustom?: boolean;
}

export interface ModelSwitcherOverlayOptions {
  readonly theme: ResolvedTheme;
  readonly hostClient?: HarsiHostClient;
  readonly currentModel?: string;
  readonly models?: readonly ModelSwitcherEntry[];
  readonly baseModels?: readonly ModelSwitcherEntry[];
  readonly maxVisible?: number;
  readonly onSelect?: (entry: ModelSwitcherEntry) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly onInvalidate?: () => void;
}

export function mergeModelSwitcherEntries(
  baseModels: readonly ModelSwitcherEntry[],
  extraModels?: readonly ModelSwitcherEntry[],
): ModelSwitcherEntry[] {
  const byId = new Map<string, ModelSwitcherEntry>();
  for (const item of baseModels) {
    byId.set(item.id, item);
  }
  for (const item of extraModels ?? []) {
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

const KNOWN_MODEL_SPECS: Readonly<
  Record<
    string,
    {
      readonly contextWindow?: number;
      readonly costInput?: number;
      readonly costOutput?: number;
    }
  >
> = {
  "anthropic/claude-haiku-4-5": {
    contextWindow: 200_000,
    costInput: 0.8,
    costOutput: 4.0,
  },
  "anthropic/claude-sonnet-4-6": {
    contextWindow: 200_000,
    costInput: 3.0,
    costOutput: 15.0,
  },
  "anthropic/claude-opus-4-6": {
    contextWindow: 200_000,
    costInput: 15.0,
    costOutput: 75.0,
  },
  "openai/gpt-4o": {
    contextWindow: 128_000,
    costInput: 2.5,
    costOutput: 10.0,
  },
  "openai/gpt-4o-mini": {
    contextWindow: 128_000,
    costInput: 0.15,
    costOutput: 0.6,
  },
};

export function formatContextWindow(tokens?: number): string {
  if (tokens === undefined || tokens <= 0) {
    return "ctx:—";
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}k ctx`;
  }
  return `${tokens} ctx`;
}

export function formatModelCost(input?: number, output?: number): string {
  if (input === undefined && output === undefined) {
    return "$—";
  }
  const i = input !== undefined ? `$${input.toFixed(2)}` : "$0.00";
  const o = output !== undefined ? `$${output.toFixed(2)}` : "$0.00";
  return `${i}/${o}/M`;
}

export function buildBuiltinModelCatalog(
  extraModels?: readonly ModelSwitcherEntry[],
): ModelSwitcherEntry[] {
  const byId = new Map<string, ModelSwitcherEntry>();
  const aliasesByModelId = new Map<string, string[]>();

  for (const [alias, modelId] of Object.entries(DEFAULT_HARNESS_MANIFEST.aliases)) {
    const existing = aliasesByModelId.get(modelId) ?? [];
    existing.push(alias);
    aliasesByModelId.set(modelId, existing);
  }

  for (const [modelId, aliases] of aliasesByModelId) {
    const slashIdx = modelId.indexOf("/");
    const provider = slashIdx >= 0 ? modelId.slice(0, slashIdx) : "builtin";
    const spec = KNOWN_MODEL_SPECS[modelId];
    byId.set(modelId, {
      id: modelId,
      provider,
      alias: aliases.join(","),
      profile: classifyModelProfile(modelId, DEFAULT_HARNESS_MANIFEST),
      ...(spec?.contextWindow !== undefined
        ? { contextWindow: spec.contextWindow }
        : {}),
      ...(spec?.costInput !== undefined ? { costInput: spec.costInput } : {}),
      ...(spec?.costOutput !== undefined ? { costOutput: spec.costOutput } : {}),
      isCustom: provider.startsWith("custom."),
    });
  }

  for (const [modelId, spec] of Object.entries(KNOWN_MODEL_SPECS)) {
    if (!byId.has(modelId)) {
      const slashIdx = modelId.indexOf("/");
      const provider = slashIdx >= 0 ? modelId.slice(0, slashIdx) : "builtin";
      byId.set(modelId, {
        id: modelId,
        provider,
        profile: classifyModelProfile(modelId, DEFAULT_HARNESS_MANIFEST),
        ...(spec.contextWindow !== undefined
          ? { contextWindow: spec.contextWindow }
          : {}),
        ...(spec.costInput !== undefined ? { costInput: spec.costInput } : {}),
        ...(spec.costOutput !== undefined ? { costOutput: spec.costOutput } : {}),
      });
    }
  }

  for (const item of extraModels ?? []) {
    byId.set(item.id, item);
  }

  return [...byId.values()];
}

export function extractCustomModelsFromHostPayload(
  data: Readonly<Record<string, unknown>>,
): ModelSwitcherEntry[] {
  const config =
    typeof data.config === "object" && data.config !== null
      ? (data.config as { readonly providers?: readonly unknown[] })
      : undefined;
  const syncState =
    typeof data.syncState === "object" && data.syncState !== null
      ? (data.syncState as { readonly providers?: unknown })
      : undefined;
  const syncProviders =
    typeof syncState?.providers === "object" && syncState.providers !== null
      ? (syncState.providers as Readonly<Record<string, unknown>>)
      : {};
  const rawProviders = Array.isArray(config?.providers)
    ? config.providers
    : Array.isArray(data.providers)
      ? data.providers
      : [];
  const byId = new Map<string, ModelSwitcherEntry>();

  const upsertModelList = (providerId: string, rawList: unknown): void => {
    if (!Array.isArray(rawList)) {
      return;
    }
    for (const rawModel of rawList) {
      const m =
        typeof rawModel === "string"
          ? { id: rawModel }
          : (rawModel as {
              readonly id?: unknown;
              readonly contextWindow?: unknown;
              readonly cost?: { readonly input?: unknown; readonly output?: unknown };
            });
      const modelId = typeof m?.id === "string" ? m.id : "";
      if (!modelId) {
        continue;
      }
      const fullId = modelId.startsWith(`${providerId}/`)
        ? modelId
        : `${providerId}/${modelId}`;
      const prev = byId.get(fullId);
      const contextWindow =
        typeof m.contextWindow === "number"
          ? m.contextWindow
          : prev?.contextWindow;
      const costInput =
        typeof m.cost?.input === "number" ? m.cost.input : prev?.costInput;
      const costOutput =
        typeof m.cost?.output === "number" ? m.cost.output : prev?.costOutput;
      byId.set(fullId, {
        id: fullId,
        provider: providerId,
        profile: classifyModelProfile(fullId, DEFAULT_HARNESS_MANIFEST),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(costInput !== undefined ? { costInput } : {}),
        ...(costOutput !== undefined ? { costOutput } : {}),
        isCustom: true,
      });
    }
  };

  for (const rawProv of rawProviders) {
    if (typeof rawProv !== "object" || rawProv === null) {
      continue;
    }
    const prov = rawProv as {
      readonly slug?: unknown;
      readonly models?: readonly unknown[];
      readonly discoveredModels?: readonly unknown[];
    };
    const slug = typeof prov.slug === "string" ? prov.slug : "";
    if (!slug) {
      continue;
    }
    const providerId = slug.startsWith("custom.") ? slug : `custom.${slug}`;
    const syncEntry = (syncProviders[providerId] ?? syncProviders[slug]) as
      | { readonly discoveredModels?: unknown }
      | undefined;
    upsertModelList(providerId, syncEntry?.discoveredModels ?? prov.discoveredModels);
    upsertModelList(providerId, prov.models);
  }
  return [...byId.values()];
}

/**
 * Interactive model switcher overlay (`Ctrl+M` / `/model`).
 */
export class ModelSwitcherOverlay implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private readonly hostClient?: HarsiHostClient;
  private readonly maxVisible: number;
  private readonly onSelect?: (entry: ModelSwitcherEntry) => void | Promise<void>;
  private readonly onClose?: () => void;
  private readonly onInvalidate?: () => void;

  private readonly baseModels: readonly ModelSwitcherEntry[] | undefined;
  private currentModel?: string;
  private entries: ModelSwitcherEntry[];
  private filtered: ModelSwitcherEntry[] = [];
  private query = "";
  private selectedIndex = 0;
  private statusNote?: string;
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    onAppendText: (text) => this.appendQueryText(text),
    onBackspace: () => this.backspaceQueryText(),
    onKey: (key) => this.handleKeyInput(key),
  });

  constructor(options: ModelSwitcherOverlayOptions) {
    this.theme = options.theme;
    this.hostClient = options.hostClient;
    this.currentModel = options.currentModel;
    this.maxVisible = Math.max(3, options.maxVisible ?? 10);
    this.onSelect = options.onSelect;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    if (options.baseModels) {
      this.baseModels = [...options.baseModels];
    } else if (options.models) {
      this.baseModels = [...options.models];
    } else {
      this.baseModels = undefined;
    }

    if (options.models) {
      this.entries = [...options.models];
    } else if (this.baseModels) {
      this.entries = [...this.baseModels];
    } else {
      this.entries = buildBuiltinModelCatalog();
    }
    this.refilter();
    this.selectCurrentModel();
  }

  async refreshFromHost(): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const res = await this.hostClient.manageCustomProviders({
        action: "list",
      });
      const customModels = extractCustomModelsFromHostPayload(res);
      this.entries =
        this.baseModels !== undefined
          ? mergeModelSwitcherEntries(this.baseModels, customModels)
          : buildBuiltinModelCatalog(customModels);
      this.refilter();
      this.selectCurrentModel();
      this.invalidate();
    } catch (error) {
      this.statusNote =
        error instanceof Error ? error.message : String(error);
      this.invalidate();
    }
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
    this.invalidate();
  }

  setModels(models: readonly ModelSwitcherEntry[]): void {
    this.entries = [...models];
    this.refilter();
    this.selectCurrentModel();
    this.invalidate();
  }

  getEntries(): readonly ModelSwitcherEntry[] {
    return this.entries;
  }

  getFilteredEntries(): readonly ModelSwitcherEntry[] {
    return this.filtered;
  }

  getSelectedEntry(): ModelSwitcherEntry | undefined {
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

    if (isEnterKey(data)) {
      const selected = this.getSelectedEntry();
      if (selected) {
        this.currentModel = selected.id;
        if (this.hostClient) {
          void this.hostClient.switchModel(selected.id);
        }
        if (this.onSelect) {
          void this.onSelect(selected);
        }
      }
      this.onClose?.();
    }
  }

  invalidate(): void {
    this.onInvalidate?.();
  }

  render(width: number): string[] {
    const innerWidth = Math.max(20, width - 4);
    const bodyLines: string[] = [];

    bodyLines.push(
      `${this.theme.fg("replCardAccent", "Filter: ")}${this.query}${this.theme.fg("replCardAccent", "▌")}`,
    );
    if (this.statusNote) {
      bodyLines.push(this.theme.fg("diagnosticError", this.statusNote));
    }
    bodyLines.push(this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))));

    if (this.filtered.length === 0) {
      bodyLines.push(
        this.theme.fg("footerText", `  No models match "${this.query}"`),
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
        const active = item.id === this.currentModel;
        const cursor = selected ? this.theme.fg("replCardAccent", "❯ ") : "  ";
        const profileBadge =
          item.profile === "frontier"
            ? this.theme.fg("badgeFrontier", "[frontier]")
            : this.theme.fg("badgeSmall", "[small]");
        const aliasBadge = item.alias
          ? ` ${this.theme.fg("replCardAccent", `[${item.alias}]`)}`
          : "";
        const customBadge = item.isCustom
          ? ` ${this.theme.fg("badgeSmall", "[custom]")}`
          : "";
        const activeBadge = active
          ? ` ${this.theme.fg("diffAdd", "● active")}`
          : "";
        const meta = this.theme.fg(
          "footerText",
          ` ${formatContextWindow(item.contextWindow)} · ${formatModelCost(item.costInput, item.costOutput)}`,
        );
        const idText = selected
          ? this.theme.fg("replCardAccent", item.id, { bold: true })
          : item.id;
        bodyLines.push(
          truncateToWidth(
            `${cursor}${profileBadge}${aliasBadge}${customBadge} ${idText}${activeBadge}${meta}`,
            innerWidth,
          ),
        );
      }

      if (this.filtered.length > this.maxVisible) {
        bodyLines.push(
          this.theme.fg(
            "footerText",
            `  (${this.selectedIndex + 1}/${this.filtered.length} models)`,
          ),
        );
      }
    }

    return renderBoxedFrame({
      title: "Switch Model [Ctrl+M]",
      subtitle: `Active: ${this.currentModel ?? "(none)"} · ${this.entries.length} available`,
      bodyLines,
      footerHint: "Type to filter · ↑/↓ select · Enter switch model · Esc close",
      width,
      theme: this.theme,
      borderRole: "overlayBorder",
    });
  }

  private selectCurrentModel(): void {
    if (!this.currentModel) {
      return;
    }
    const idx = this.filtered.findIndex((m) => m.id === this.currentModel);
    if (idx >= 0) {
      this.selectedIndex = idx;
    }
  }

  private refilter(): void {
    const q = this.query.trim();
    if (!q) {
      this.filtered = [...this.entries];
      this.selectedIndex = 0;
      return;
    }

    const lowerQuery = q.toLowerCase();
    const scored: { readonly entry: ModelSwitcherEntry; readonly score: number }[] = [];
    for (const entry of this.entries) {
      const hay = `${entry.id} ${entry.alias ?? ""} ${entry.profile} ${entry.provider}`;
      const slashIdx = entry.id.indexOf("/");
      const basenameStart = slashIdx >= 0 ? slashIdx + 1 : 0;
      const score = scoreFuzzyCandidate(
        lowerQuery,
        hay.toLowerCase(),
        basenameStart,
      );
      if (Number.isFinite(score)) {
        scored.push({ entry, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
    this.filtered = scored.map((s) => s.entry);
    this.selectedIndex = 0;
  }
}
