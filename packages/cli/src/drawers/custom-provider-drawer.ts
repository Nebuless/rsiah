import type { HarsiHostClient } from "@harsi/core";
import {
  SYNTHETIC_ENV_VAR,
  SYNTHETIC_OPENAI_BASE_URL,
  type CustomAuthMode,
  type CustomProtocolApi,
} from "@harsi/providers";
import type { ResolvedTheme } from "../theme/loader.js";
import { piMatchesKey, truncateToWidth } from "../tui-adapter.js";
import { SingleLineTextInputAdapter } from "../overlays/menu-input-adapter.js";
import {
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isLeftKey,
  isRightKey,
  isShiftTabKey,
  isTabKey,
  isUpKey,
  popLastCodePoint,
  renderBoxedFrame,
  type OverlayLifecycleComponent,
} from "../overlays/overlay-frame.js";

export const CUSTOM_PROVIDER_PROTOCOLS: readonly CustomProtocolApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];

export const CUSTOM_PROVIDER_AUTH_MODES: readonly CustomAuthMode[] = [
  "api_key",
  "bearer",
  "x-api-key",
  "none",
];

export type CustomCompatFlagKey =
  | "supportsStore"
  | "supportsStrictMode"
  | "forceAdaptiveThinking"
  | "supportsReasoningEffort";

export interface CustomProviderDrawerItem {
  readonly slug: string;
  readonly name: string;
  readonly protocol: CustomProtocolApi;
  readonly baseUrl: string;
  readonly authMode: CustomAuthMode;
  readonly envVar?: string;
  readonly hasSecret: boolean;
  readonly models: readonly string[];
  readonly configuredModels?: readonly string[];
  readonly compat: Readonly<Partial<Record<CustomCompatFlagKey, boolean>>>;
}

export interface CustomProviderDrawerOptions {
  readonly theme: ResolvedTheme;
  readonly hostClient?: HarsiHostClient;
  readonly initialData?: Readonly<Record<string, unknown>>;
  readonly onProvidersChanged?: () => void | Promise<void>;
  readonly onClose?: () => void;
  readonly onInvalidate?: () => void;
}

type FormFieldId =
  | "slug"
  | "baseUrl"
  | "protocol"
  | "authMode"
  | "apiKey"
  | "envVar"
  | "models"
  | "supportsStore"
  | "supportsStrictMode"
  | "forceAdaptiveThinking"
  | "supportsReasoningEffort"
  | "save";

const FORM_FIELDS: readonly FormFieldId[] = [
  "slug",
  "baseUrl",
  "protocol",
  "authMode",
  "apiKey",
  "envVar",
  "models",
  "supportsStore",
  "supportsStrictMode",
  "forceAdaptiveThinking",
  "supportsReasoningEffort",
  "save",
];

function parseProtocol(raw: unknown): CustomProtocolApi {
  if (
    raw === "openai-completions" ||
    raw === "openai-responses" ||
    raw === "anthropic-messages" ||
    raw === "google-generative-ai"
  ) {
    return raw;
  }
  return "openai-completions";
}

function parseAuthMode(raw: unknown): CustomAuthMode {
  if (
    raw === "api_key" ||
    raw === "bearer" ||
    raw === "x-api-key" ||
    raw === "none"
  ) {
    return raw;
  }
  return "api_key";
}

function parseCompatFlags(
  raw: unknown,
): Partial<Record<CustomCompatFlagKey, boolean>> {
  if (typeof raw !== "object" || raw === null) {
    return {};
  }
  const obj = raw as Readonly<Record<string, unknown>>;
  const out: Partial<Record<CustomCompatFlagKey, boolean>> = {};
  const keys: readonly CustomCompatFlagKey[] = [
    "supportsStore",
    "supportsStrictMode",
    "forceAdaptiveThinking",
    "supportsReasoningEffort",
  ];
  for (const key of keys) {
    if (typeof obj[key] === "boolean") {
      out[key] = obj[key];
    }
  }
  return out;
}

function extractModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((m) =>
      typeof m === "string"
        ? m
        : typeof m === "object" && m !== null && typeof (m as { id?: unknown }).id === "string"
          ? String((m as { id?: unknown }).id)
          : "",
    )
    .filter((id) => id.length > 0);
}

function mergeUniqueStrings(
  first: readonly string[],
  second: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of first) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  for (const item of second) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function parseCustomProvidersListPayload(
  data: Readonly<Record<string, unknown>> | undefined,
): CustomProviderDrawerItem[] {
  if (!data) {
    return [];
  }
  const hasSecretBySlug =
    typeof data.hasSecretBySlug === "object" && data.hasSecretBySlug !== null
      ? (data.hasSecretBySlug as Readonly<Record<string, unknown>>)
      : {};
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

  const items: CustomProviderDrawerItem[] = [];
  for (const raw of rawProviders) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const obj = raw as Readonly<Record<string, unknown>>;
    const slug = typeof obj.slug === "string" ? obj.slug : "";
    if (!slug) {
      continue;
    }
    const providerId = slug.startsWith("custom.") ? slug : `custom.${slug}`;
    const syncEntry = (syncProviders[providerId] ?? syncProviders[slug]) as
      | { readonly discoveredModels?: unknown }
      | undefined;
    const configuredModels = extractModelIds(obj.models);
    const discoveredModels = extractModelIds(
      syncEntry?.discoveredModels ?? obj.discoveredModels,
    );
    const models = mergeUniqueStrings(configuredModels, discoveredModels);
    items.push({
      slug,
      name: typeof obj.name === "string" && obj.name.length > 0 ? obj.name : slug,
      protocol: parseProtocol(obj.protocol),
      baseUrl: typeof obj.baseUrl === "string" ? obj.baseUrl : "",
      authMode: parseAuthMode(obj.authMode),
      ...(typeof obj.envVar === "string" && obj.envVar.length > 0
        ? { envVar: obj.envVar }
        : {}),
      hasSecret: Boolean(hasSecretBySlug[slug]),
      models,
      configuredModels,
      compat: parseCompatFlags(obj.compat),
    });
  }
  return items;
}

function cycleArrayValue<T>(
  list: readonly T[],
  current: T,
  delta: 1 | -1,
): T {
  const idx = list.indexOf(current);
  if (idx === -1) {
    return list[0]!;
  }
  const next = (idx + delta + list.length) % list.length;
  return list[next]!;
}

function cycleOptionalBoolean(current: boolean | undefined): boolean | undefined {
  if (current === undefined) {
    return true;
  }
  if (current === true) {
    return false;
  }
  return undefined;
}

/**
 * Interactive Custom Providers Drawer (`/custom-provider`).
 * Never renders raw secret characters in ANSI output (`•` mask only).
 */
export class CustomProviderDrawer implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private readonly hostClient?: HarsiHostClient;
  private readonly onProvidersChanged?: () => void | Promise<void>;
  private readonly onClose?: () => void;
  private readonly onInvalidate?: () => void;

  private mode: "list" | "form" = "list";
  private providers: CustomProviderDrawerItem[] = [];
  private selectedIndex = 0;
  private statusMessage = "";
  private statusIsError = false;
  private discoveredBySlug = new Map<string, readonly string[]>();

  // Form state (secretBuffer is kept strictly in memory and masked on render)
  private formFieldIndex = 0;
  private formIsEdit = false;
  private formSlug = "";
  private formBaseUrl = "";
  private formProtocol: CustomProtocolApi = "openai-completions";
  private formAuthMode: CustomAuthMode = "api_key";
  private secretBuffer = "";
  private formHadStoredSecret = false;
  private formEnvVar = "";
  private formModels = "";
  private formCompat: Partial<Record<CustomCompatFlagKey, boolean>> = {};
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    isTextActive: () => this.isTextInputActive(),
    onAppendText: (text) => this.appendFormText(text),
    onBackspace: () => this.backspaceFormText(),
    onKey: (key) => {
      if (this.mode === "form") {
        this.handleFormInput(key);
      } else {
        this.handleListInput(key);
      }
    },
  });

  constructor(options: CustomProviderDrawerOptions) {
    this.theme = options.theme;
    this.hostClient = options.hostClient;
    this.onProvidersChanged = options.onProvidersChanged;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    if (options.initialData) {
      this.providers = parseCustomProvidersListPayload(options.initialData);
    }
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
    this.invalidate();
  }

  getMode(): "list" | "form" {
    return this.mode;
  }

  getProviders(): readonly CustomProviderDrawerItem[] {
    return this.providers;
  }

  getSelectedProvider(): CustomProviderDrawerItem | undefined {
    return this.providers[this.selectedIndex];
  }

  getStatusMessage(): string {
    return this.statusMessage;
  }

  getMaskedSecret(): string {
    return "•".repeat(this.secretBuffer.length);
  }

  getFormField(): FormFieldId {
    return FORM_FIELDS[this.formFieldIndex] ?? "slug";
  }

  async refreshFromHost(): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const data = await this.hostClient.manageCustomProviders({
        action: "list",
      });
      if (typeof data.syncState === "object" && data.syncState !== null) {
        this.discoveredBySlug.clear();
      }
      this.providers = parseCustomProvidersListPayload(data);
      if (this.selectedIndex >= this.providers.length) {
        this.selectedIndex = Math.max(0, this.providers.length - 1);
      }
      this.invalidate();
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  handleEscape(): boolean {
    if (this.mode === "form") {
      this.clearSecretBuffer();
      this.mode = "list";
      this.setStatus("Canceled provider form", false);
      return true;
    }
    this.clearSecretBuffer();
    return false;
  }

  dispose(): void {
    this.inputAdapter.dispose();
    this.clearSecretBuffer();
  }

  private isTextInputActive(): boolean {
    if (this.mode !== "form") {
      return false;
    }
    const field = this.getFormField();
    return (
      field === "slug" ||
      field === "baseUrl" ||
      field === "apiKey" ||
      field === "envVar" ||
      field === "models"
    );
  }

  private appendFormText(text: string): void {
    this.applyTextEdit(this.getFormField(), "append", text);
    this.invalidate();
  }

  private backspaceFormText(): void {
    this.applyTextEdit(this.getFormField(), "backspace", "");
    this.invalidate();
  }

  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }

  invalidate(): void {
    this.onInvalidate?.();
  }

  render(width: number): string[] {
    const innerWidth = Math.max(24, width - 4);
    const bodyLines =
      this.mode === "form"
        ? this.renderFormLines(innerWidth)
        : this.renderListLines(innerWidth);

    const footerHint =
      this.mode === "form"
        ? "↑/↓/Tab field · ←/→/Space cycle · Ctrl+S save · Esc back"
        : "[A]dd · [Y] Synthetic · [E]dit · [D]iscover · [T]est · [S]ync · [X] delete · Esc close";

    return renderBoxedFrame({
      title: "Custom Providers [/custom-provider]",
      subtitle:
        this.mode === "form"
          ? this.formIsEdit
            ? `Edit custom.${this.formSlug}`
            : "Add custom.* provider (secrets masked and stored in credentials/)"
          : `${this.providers.length} configured custom.* provider(s)`,
      bodyLines,
      footerHint,
      width,
      theme: this.theme,
      borderRole: "drawerBorder",
    });
  }

  private renderListLines(innerWidth: number): string[] {
    const lines: string[] = [];

    if (this.providers.length === 0) {
      lines.push(
        this.theme.fg(
          "footerText",
          "  No custom providers configured. Press [A] to add one.",
        ),
      );
    } else {
      for (let i = 0; i < this.providers.length; i++) {
        const p = this.providers[i]!;
        const selected = i === this.selectedIndex;
        const cursor = selected ? this.theme.fg("replCardAccent", "❯ ") : "  ";
        const keyBadge = p.hasSecret
          ? this.theme.fg("diffAdd", "[key:set]")
          : p.envVar
            ? this.theme.fg("badgeSmall", `[env:${p.envVar}]`)
            : this.theme.fg("footerText", "[no-key]");
        const protoBadge = this.theme.fg("badgeFrontier", `[${p.protocol}]`);
        const title = selected
          ? this.theme.fg("replCardAccent", `custom.${p.slug}`, { bold: true })
          : `custom.${p.slug}`;
        const rowModels = mergeUniqueStrings(
          p.models,
          this.discoveredBySlug.get(p.slug) ?? [],
        );
        const modelCount = this.theme.fg(
          "footerText",
          ` (${rowModels.length} model${rowModels.length === 1 ? "" : "s"})`,
        );
        lines.push(
          truncateToWidth(
            `${cursor}${title} ${protoBadge} ${keyBadge}${modelCount}`,
            innerWidth,
          ),
        );
      }

      const active = this.getSelectedProvider();
      if (active) {
        lines.push(
          this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))),
        );
        lines.push(
          truncateToWidth(
            `  ${this.theme.fg("footerText", "Base URL:")} ${active.baseUrl}`,
            innerWidth,
          ),
        );
        lines.push(
          truncateToWidth(
            `  ${this.theme.fg("footerText", "Auth:")} ${active.authMode}${active.envVar ? ` (env: ${active.envVar})` : ""}`,
            innerWidth,
          ),
        );
        const compatEntries = Object.entries(active.compat)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(", ");
        lines.push(
          truncateToWidth(
            `  ${this.theme.fg("footerText", "Compat:")} ${compatEntries || "(defaults)"}`,
            innerWidth,
          ),
        );
        const shownModels = mergeUniqueStrings(
          active.models,
          this.discoveredBySlug.get(active.slug) ?? [],
        );
        lines.push(
          truncateToWidth(
            `  ${this.theme.fg("footerText", "Models:")} ${shownModels.length > 0 ? shownModels.join(", ") : "(none)"}`,
            innerWidth,
          ),
        );
      }
    }

    if (this.statusMessage) {
      lines.push(
        this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))),
      );
      lines.push(
        truncateToWidth(
          this.statusIsError
            ? this.theme.fg("diagnosticError", this.statusMessage)
            : this.theme.fg("diffAdd", this.statusMessage),
          innerWidth,
        ),
      );
    }

    return lines;
  }

  private renderFormLines(innerWidth: number): string[] {
    const lines: string[] = [];
    const activeField = this.getFormField();

    const row = (
      field: FormFieldId,
      label: string,
      value: string,
    ): void => {
      const focused = activeField === field;
      const prefix = focused ? this.theme.fg("replCardAccent", "❯ ") : "  ";
      const styledLabel = focused
        ? this.theme.fg("replCardAccent", `${label}:`, { bold: true })
        : this.theme.fg("footerText", `${label}:`);
      const cursor = focused ? this.theme.fg("replCardAccent", "▌") : "";
      lines.push(
        truncateToWidth(`${prefix}${styledLabel} ${value}${cursor}`, innerWidth),
      );
    };

    row("slug", "Slug", this.formSlug || this.theme.fg("footerText", "<slug>"));
    row(
      "baseUrl",
      "Base URL",
      this.formBaseUrl || this.theme.fg("footerText", "http://127.0.0.1:11434/v1"),
    );
    row("protocol", "Protocol", `[${this.formProtocol}] (Space/←/→)`);
    row("authMode", "Auth Mode", `[${this.formAuthMode}] (Space/←/→)`);

    // CRITICAL: Render ONLY `•` bullets for secretBuffer, NEVER raw characters!
    const maskedSecret =
      this.secretBuffer.length > 0
        ? this.getMaskedSecret()
        : this.formHadStoredSecret
          ? this.theme.fg("footerText", "(stored key kept; type to replace)")
          : this.theme.fg("footerText", "(empty)");
    row("apiKey", "API Key", maskedSecret);

    row(
      "envVar",
      "Env Var",
      this.formEnvVar || this.theme.fg("footerText", "(optional)"),
    );
    row(
      "models",
      "Models",
      this.formModels || this.theme.fg("footerText", "qwen3-8b, llama3.3-70b"),
    );

    const compatValue = (key: CustomCompatFlagKey): string => {
      const v = this.formCompat[key];
      return v === undefined ? "[unset]" : v ? "[true]" : "[false]";
    };

    row("supportsStore", "Compat supportsStore", compatValue("supportsStore"));
    row(
      "supportsStrictMode",
      "Compat supportsStrictMode",
      compatValue("supportsStrictMode"),
    );
    row(
      "forceAdaptiveThinking",
      "Compat forceAdaptiveThinking",
      compatValue("forceAdaptiveThinking"),
    );
    row(
      "supportsReasoningEffort",
      "Compat supportsReasoningEffort",
      compatValue("supportsReasoningEffort"),
    );

    const saveFocused = activeField === "save";
    const saveBtn = saveFocused
      ? this.theme.fg("diffAdd", "❯ [ Save Provider ]", { bold: true })
      : "  [ Save Provider ]";
    lines.push(saveBtn);

    if (this.statusMessage) {
      lines.push(
        truncateToWidth(
          this.statusIsError
            ? this.theme.fg("diagnosticError", this.statusMessage)
            : this.theme.fg("diffAdd", this.statusMessage),
          innerWidth,
        ),
      );
    }

    return lines;
  }

  private handleListInput(data: string): void {
    if (isEscapeKey(data)) {
      this.clearSecretBuffer();
      this.onClose?.();
      return;
    }

    if (isUpKey(data) || data === "k") {
      if (this.providers.length > 0) {
        this.selectedIndex =
          this.selectedIndex === 0
            ? this.providers.length - 1
            : this.selectedIndex - 1;
        this.invalidate();
      }
      return;
    }

    if (isDownKey(data) || data === "j") {
      if (this.providers.length > 0) {
        this.selectedIndex =
          this.selectedIndex >= this.providers.length - 1
            ? 0
            : this.selectedIndex + 1;
        this.invalidate();
      }
      return;
    }

    if (data === "a" || data === "A" || data === "n" || data === "N") {
      this.openAddForm();
      return;
    }

    if (data === "y" || data === "Y") {
      this.openSyntheticPresetForm();
      return;
    }

    if (isEnterKey(data) || data === "e" || data === "E") {
      const selected = this.getSelectedProvider();
      if (selected) {
        this.openEditForm(selected);
      }
      return;
    }

    if (data === "d" || data === "D") {
      const selected = this.getSelectedProvider();
      if (selected) {
        void this.discoverModels(selected.slug);
      }
      return;
    }

    if (data === "t" || data === "T") {
      const selected = this.getSelectedProvider();
      if (selected) {
        void this.testConnection(selected.slug);
      }
      return;
    }

    if (data === "s" || data === "S") {
      void this.syncModelsDev();
      return;
    }

    if (
      data === "x" ||
      data === "X" ||
      piMatchesKey(data, "delete")
    ) {
      const selected = this.getSelectedProvider();
      if (selected) {
        void this.deleteProvider(selected.slug);
      }
    }
  }

  private handleFormInput(data: string): void {
    if (isEscapeKey(data)) {
      this.handleEscape();
      return;
    }

    if (piMatchesKey(data, "ctrl+s")) {
      void this.saveForm();
      return;
    }

    if (isUpKey(data) || isShiftTabKey(data)) {
      this.formFieldIndex =
        this.formFieldIndex === 0
          ? FORM_FIELDS.length - 1
          : this.formFieldIndex - 1;
      this.invalidate();
      return;
    }

    if (isDownKey(data) || isTabKey(data)) {
      this.formFieldIndex =
        this.formFieldIndex >= FORM_FIELDS.length - 1
          ? 0
          : this.formFieldIndex + 1;
      this.invalidate();
      return;
    }

    const field = this.getFormField();

    if (field === "save") {
      if (isEnterKey(data) || data === " ") {
        void this.saveForm();
      }
      return;
    }

    if (field === "protocol") {
      if (isRightKey(data) || data === " " || isEnterKey(data)) {
        this.formProtocol = cycleArrayValue(
          CUSTOM_PROVIDER_PROTOCOLS,
          this.formProtocol,
          1,
        );
        this.invalidate();
      } else if (isLeftKey(data)) {
        this.formProtocol = cycleArrayValue(
          CUSTOM_PROVIDER_PROTOCOLS,
          this.formProtocol,
          -1,
        );
        this.invalidate();
      }
      return;
    }

    if (field === "authMode") {
      if (isRightKey(data) || data === " " || isEnterKey(data)) {
        this.formAuthMode = cycleArrayValue(
          CUSTOM_PROVIDER_AUTH_MODES,
          this.formAuthMode,
          1,
        );
        this.invalidate();
      } else if (isLeftKey(data)) {
        this.formAuthMode = cycleArrayValue(
          CUSTOM_PROVIDER_AUTH_MODES,
          this.formAuthMode,
          -1,
        );
        this.invalidate();
      }
      return;
    }

    if (
      field === "supportsStore" ||
      field === "supportsStrictMode" ||
      field === "forceAdaptiveThinking" ||
      field === "supportsReasoningEffort"
    ) {
      if (
        data === " " ||
        isLeftKey(data) ||
        isRightKey(data) ||
        isEnterKey(data)
      ) {
        const next = cycleOptionalBoolean(this.formCompat[field]);
        if (next === undefined) {
          delete this.formCompat[field];
        } else {
          this.formCompat[field] = next;
        }
        this.invalidate();
      }
      return;
    }

    if (isEnterKey(data)) {
      this.formFieldIndex = Math.min(
        FORM_FIELDS.length - 1,
        this.formFieldIndex + 1,
      );
      this.invalidate();
    }
  }

  private applyTextEdit(
    field: FormFieldId,
    op: "append" | "backspace",
    text: string,
  ): void {
    const update = (current: string): string =>
      op === "backspace" ? popLastCodePoint(current) : `${current}${text}`;

    if (field === "slug") {
      this.formSlug = update(this.formSlug);
    } else if (field === "baseUrl") {
      this.formBaseUrl = update(this.formBaseUrl);
    } else if (field === "apiKey") {
      this.secretBuffer = update(this.secretBuffer);
    } else if (field === "envVar") {
      this.formEnvVar = update(this.formEnvVar);
    } else if (field === "models") {
      this.formModels = update(this.formModels);
    }
  }

  private openAddForm(): void {
    this.clearSecretBuffer();
    this.mode = "form";
    this.formIsEdit = false;
    this.formFieldIndex = 0;
    this.formSlug = "";
    this.formBaseUrl = "";
    this.formProtocol = "openai-completions";
    this.formAuthMode = "api_key";
    this.formHadStoredSecret = false;
    this.formEnvVar = "";
    this.formModels = "";
    this.formCompat = {};
    this.statusMessage = "";
    this.statusIsError = false;
    this.invalidate();
  }

  private openSyntheticPresetForm(): void {
    this.clearSecretBuffer();
    this.mode = "form";
    this.formIsEdit = false;
    this.formFieldIndex = FORM_FIELDS.indexOf("apiKey");
    this.formSlug = "synthetic";
    this.formBaseUrl = SYNTHETIC_OPENAI_BASE_URL;
    this.formProtocol = "openai-completions";
    this.formAuthMode = "bearer";
    this.formHadStoredSecret = false;
    this.formEnvVar = SYNTHETIC_ENV_VAR;
    this.formModels = "syn:large:text, syn:small:text, syn:large:vision, syn:small:vision";
    this.formCompat = {
      supportsStore: false,
      supportsReasoningEffort: true,
    };
    this.statusMessage = "Loaded Synthetic.new preset — enter API key (or rely on SYNTHETIC_API_KEY) and Ctrl+S to save.";
    this.statusIsError = false;
    this.invalidate();
  }

  private openEditForm(item: CustomProviderDrawerItem): void {
    this.clearSecretBuffer();
    this.mode = "form";
    this.formIsEdit = true;
    this.formFieldIndex = 0;
    this.formSlug = item.slug;
    this.formBaseUrl = item.baseUrl;
    this.formProtocol = item.protocol;
    this.formAuthMode = item.authMode;
    this.formHadStoredSecret = item.hasSecret;
    this.formEnvVar = item.envVar ?? "";
    this.formModels = (item.configuredModels ?? item.models).join(", ");
    this.formCompat = { ...item.compat };
    this.statusMessage = "";
    this.statusIsError = false;
    this.invalidate();
  }

  private async saveForm(): Promise<void> {
    const slug = this.formSlug.trim();
    const baseUrl = this.formBaseUrl.trim();
    if (!slug || !baseUrl) {
      this.setStatus("Slug and Base URL are required", true);
      return;
    }

    const models = this.formModels
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const compat: Partial<Record<CustomCompatFlagKey, boolean>> = {
      ...this.formCompat,
    };
    const secretToSend = this.secretBuffer;
    this.clearSecretBuffer();

    const payload: Record<string, unknown> = {
      name: slug,
      baseUrl,
      protocol: this.formProtocol,
      authMode: this.formAuthMode,
      models,
      ...(this.formEnvVar.trim() ? { envVar: this.formEnvVar.trim() } : {}),
      ...(Object.keys(compat).length > 0 ? { compat } : {}),
      ...(secretToSend.length > 0 ? { apiKey: secretToSend } : {}),
    };

    if (!this.hostClient) {
      this.mode = "list";
      this.setStatus(`Saved custom.${slug} (local)`, false);
      return;
    }

    try {
      const upsertRes = await this.hostClient.manageCustomProviders({
        action: "upsert",
        slug,
        payload,
      });
      const effectiveSlug =
        typeof upsertRes.slug === "string" && upsertRes.slug.trim().length > 0
          ? upsertRes.slug.trim()
          : slug;
      this.mode = "list";

      let discoverNote = "";
      let discoverFailed = false;
      try {
        const discoverRes = await this.hostClient.manageCustomProviders({
          action: "discover",
          slug: effectiveSlug,
        });
        const ids = extractModelIds(
          Array.isArray(discoverRes.models)
            ? discoverRes.models
            : discoverRes.discoveredModels,
        );
        this.discoveredBySlug.set(effectiveSlug, ids);
        discoverNote = ` (discovered ${ids.length} model${ids.length === 1 ? "" : "s"})`;
      } catch (error) {
        discoverFailed = true;
        discoverNote = ` (discovery failed: ${error instanceof Error ? error.message : String(error)})`;
      }

      await this.refreshFromHost();
      const idx = this.providers.findIndex((p) => p.slug === effectiveSlug);
      if (idx >= 0) {
        this.selectedIndex = idx;
      }
      await this.onProvidersChanged?.();
      this.setStatus(`Saved custom.${effectiveSlug}${discoverNote}`, discoverFailed);
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private async discoverModels(slug: string): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const res = await this.hostClient.manageCustomProviders({
        action: "discover",
        slug,
      });
      const ids = extractModelIds(
        Array.isArray(res.models) ? res.models : res.discoveredModels,
      );
      this.discoveredBySlug.set(slug, ids);
      await this.refreshFromHost();
      await this.onProvidersChanged?.();
      this.setStatus(
        `Discovered ${ids.length} model(s) for custom.${slug}`,
        false,
      );
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private async testConnection(slug: string): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const res = await this.hostClient.manageCustomProviders({
        action: "test",
        slug,
      });
      if (res.ok) {
        const count =
          typeof res.modelCount === "number" ? ` (${res.modelCount} models)` : "";
        this.setStatus(`Connection OK for custom.${slug}${count}`, false);
      } else {
        this.setStatus(
          `Connection failed for custom.${slug}: ${String(res.error ?? "unreachable")}`,
          true,
        );
      }
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private async syncModelsDev(): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const res = await this.hostClient.manageCustomProviders({
        action: "sync",
      });
      if (res.offline) {
        this.setStatus(
          String(res.warning ?? "models.dev sync offline; kept existing metadata"),
          true,
        );
      } else {
        this.setStatus(
          `Synced models.dev metadata (${String(res.synced ?? 0)} provider(s))`,
          false,
        );
      }
      await this.onProvidersChanged?.();
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private async deleteProvider(slug: string): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      await this.hostClient.manageCustomProviders({
        action: "remove",
        slug,
      });
      this.discoveredBySlug.delete(slug);
      await this.refreshFromHost();
      await this.onProvidersChanged?.();
      this.setStatus(`Removed custom.${slug}`, false);
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private clearSecretBuffer(): void {
    this.secretBuffer = "";
  }

  private setStatus(message: string, isError: boolean): void {
    this.statusMessage = message;
    this.statusIsError = isError;
    this.invalidate();
  }
}
