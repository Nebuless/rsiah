import type { HarsiHostClient } from "@harsi/core";
import type { ResolvedTheme } from "../theme/loader.js";
import { piMatchesKey, truncateToWidth, wrapTextWithAnsi } from "../tui-adapter.js";
import { SingleLineTextInputAdapter } from "../overlays/menu-input-adapter.js";
import {
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isShiftTabKey,
  isTabKey,
  isUpKey,
  popLastCodePoint,
  renderBoxedFrame,
  type OverlayLifecycleComponent,
} from "../overlays/overlay-frame.js";

export type SkillDrawerScope = "global" | "project" | "synthesized";

export interface SkillsDrawerItem {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly path?: string;
  readonly source: SkillDrawerScope;
  readonly enabled: boolean;
  readonly content?: string;
}

export interface SkillsDrawerOptions {
  readonly theme: ResolvedTheme;
  readonly hostClient?: HarsiHostClient;
  readonly initialData?: Readonly<Record<string, unknown>>;
  readonly onInsertSkill?: (slug: string) => void | Promise<void>;
  readonly onSkillsChanged?: () => void | Promise<void>;
  readonly onClose?: () => void;
  readonly onInvalidate?: () => void;
}

type CreateFieldId = "slug" | "title" | "description" | "content" | "save";

const CREATE_FIELDS: readonly CreateFieldId[] = [
  "slug",
  "title",
  "description",
  "content",
  "save",
];

function parseSkillScope(
  rawSource: unknown,
  rawSynthesized?: unknown,
): SkillDrawerScope {
  if (rawSynthesized === true || rawSource === "synthesized") {
    return "synthesized";
  }
  if (rawSource === "project") {
    return "project";
  }
  return "global";
}

export function formatSkillScopeBadge(scope: SkillDrawerScope): string {
  switch (scope) {
    case "global":
      return "[G]";
    case "project":
      return "[P]";
    case "synthesized":
      return "[S]";
  }
}

export function parseSkillsListPayload(
  data: Readonly<Record<string, unknown>> | undefined,
): SkillsDrawerItem[] {
  if (!data) {
    return [];
  }
  const rawSkills = Array.isArray(data.skills) ? data.skills : [];
  const items: SkillsDrawerItem[] = [];

  for (const raw of rawSkills) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const obj = raw as Readonly<Record<string, unknown>>;
    const slug = typeof obj.slug === "string" ? obj.slug : "";
    if (!slug) {
      continue;
    }
    const name =
      typeof obj.name === "string" && obj.name.length > 0 ? obj.name : slug;
    const description =
      typeof obj.description === "string" && obj.description.length > 0
        ? obj.description
        : undefined;
    const skillPath =
      typeof obj.path === "string" && obj.path.length > 0
        ? obj.path
        : typeof obj.filePath === "string" && obj.filePath.length > 0
          ? obj.filePath
          : undefined;
    const content =
      typeof obj.content === "string" && obj.content.length > 0
        ? obj.content
        : undefined;
    const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;

    items.push({
      slug,
      name,
      ...(description ? { description } : {}),
      ...(skillPath ? { path: skillPath } : {}),
      source: parseSkillScope(obj.source, obj.synthesized),
      enabled,
      ...(content ? { content } : {}),
    });
  }

  return items;
}

/**
 * Interactive Skills Manager Drawer (`/skills`).
 * Supports listing with `[G]`/`[P]`/`[S]` badges, previewing `SKILL.md`,
 * enabling/disabling, inserting `/skill:<slug>` into EditorBar, creating, and deleting.
 */
export class SkillsDrawer implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private readonly hostClient?: HarsiHostClient;
  private readonly onInsertSkill?: (slug: string) => void | Promise<void>;
  private readonly onSkillsChanged?: () => void | Promise<void>;
  private readonly onClose?: () => void;
  private readonly onInvalidate?: () => void;

  private mode: "list" | "preview" | "create" = "list";
  private skills: SkillsDrawerItem[] = [];
  private selectedIndex = 0;
  private previewSlug = "";
  private previewContent = "";
  private previewPath = "";
  private statusMessage = "";
  private statusIsError = false;

  private createFieldIndex = 0;
  private createSlug = "";
  private createTitle = "";
  private createDescription = "";
  private createContent = "";
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    isTextActive: () => this.isTextInputActive(),
    onAppendText: (text) => this.appendCreateText(text),
    onBackspace: () => this.backspaceCreateText(),
    onKey: (key) => {
      if (this.mode === "preview") {
        this.handlePreviewInput(key);
      } else if (this.mode === "create") {
        this.handleCreateInput(key);
      } else {
        this.handleListInput(key);
      }
    },
  });

  constructor(options: SkillsDrawerOptions) {
    this.theme = options.theme;
    this.hostClient = options.hostClient;
    this.onInsertSkill = options.onInsertSkill;
    this.onSkillsChanged = options.onSkillsChanged;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    if (options.initialData) {
      this.skills = parseSkillsListPayload(options.initialData);
    }
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
    this.invalidate();
  }

  setSkills(skills: readonly SkillsDrawerItem[]): void {
    this.skills = [...skills];
    if (this.selectedIndex >= this.skills.length) {
      this.selectedIndex = Math.max(0, this.skills.length - 1);
    }
    this.invalidate();
  }

  getMode(): "list" | "preview" | "create" {
    return this.mode;
  }

  getSkills(): readonly SkillsDrawerItem[] {
    return this.skills;
  }

  getSelectedSkill(): SkillsDrawerItem | undefined {
    return this.skills[this.selectedIndex];
  }

  getPreviewContent(): string {
    return this.previewContent;
  }

  getStatusMessage(): string {
    return this.statusMessage;
  }

  getCreateField(): CreateFieldId {
    return CREATE_FIELDS[this.createFieldIndex] ?? "slug";
  }

  async refreshFromHost(): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const data = await this.hostClient.manageSkills({ action: "list" });
      this.skills = parseSkillsListPayload(data);
      if (this.selectedIndex >= this.skills.length) {
        this.selectedIndex = Math.max(0, this.skills.length - 1);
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
    if (this.mode === "preview") {
      this.mode = "list";
      this.invalidate();
      return true;
    }
    if (this.mode === "create") {
      this.mode = "list";
      this.setStatus("Canceled new skill", false);
      return true;
    }
    return false;
  }

  dispose(): void {
    this.inputAdapter.dispose();
  }

  private isTextInputActive(): boolean {
    return this.mode === "create" && this.getCreateField() !== "save";
  }

  private appendCreateText(text: string): void {
    this.applyCreateEdit(this.getCreateField(), "append", text);
    this.invalidate();
  }

  private backspaceCreateText(): void {
    this.applyCreateEdit(this.getCreateField(), "backspace", "");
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
    let bodyLines: string[];
    let subtitle: string;
    let footerHint: string;

    if (this.mode === "preview") {
      bodyLines = this.renderPreviewLines(innerWidth);
      subtitle = `Preview SKILL.md: /skill:${this.previewSlug}`;
      footerHint = "[I]nsert into editor · [T]oggle enable · Esc back to list";
    } else if (this.mode === "create") {
      bodyLines = this.renderCreateLines(innerWidth);
      subtitle = "Create synthesized global skill in ~/.harsi/harness/skills/";
      footerHint = "↑/↓/Tab field · Ctrl+S save · Esc back to list";
    } else {
      bodyLines = this.renderListLines(innerWidth);
      subtitle = `${this.skills.length} discovered skill(s) · [G]lobal [P]roject [S]ynthesized`;
      footerHint =
        "[Enter/P] preview · [I]nsert · [T/Space] toggle · [C]reate · [X] delete · Esc close";
    }

    return renderBoxedFrame({
      title: "Skills Manager [/skills]",
      subtitle,
      bodyLines,
      footerHint,
      width,
      theme: this.theme,
      borderRole: "drawerBorder",
    });
  }

  private renderListLines(innerWidth: number): string[] {
    const lines: string[] = [];

    if (this.skills.length === 0) {
      lines.push(
        this.theme.fg(
          "footerText",
          "  No skills found. Press [C] to create a new skill.",
        ),
      );
    } else {
      for (let i = 0; i < this.skills.length; i++) {
        const skill = this.skills[i]!;
        const selected = i === this.selectedIndex;
        const cursor = selected ? this.theme.fg("replCardAccent", "❯ ") : "  ";
        const scopeBadge = this.theme.fg(
          skill.source === "project"
            ? "badgeFrontier"
            : skill.source === "synthesized"
              ? "badgeSmall"
              : "footerText",
          formatSkillScopeBadge(skill.source),
        );
        const stateBadge = skill.enabled
          ? this.theme.fg("diffAdd", "[enabled]")
          : this.theme.fg("diffDel", "[disabled]");
        const slugText = selected
          ? this.theme.fg("replCardAccent", `/skill:${skill.slug}`, { bold: true })
          : `/skill:${skill.slug}`;
        const desc = skill.description
          ? ` ${this.theme.fg("footerText", `— ${skill.description}`)}`
          : "";
        lines.push(
          truncateToWidth(
            `${cursor}${scopeBadge} ${stateBadge} ${slugText}${desc}`,
            innerWidth,
          ),
        );
      }

      const active = this.getSelectedSkill();
      if (active) {
        lines.push(
          this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))),
        );
        lines.push(
          truncateToWidth(
            `  ${this.theme.fg("footerText", "Name:")} ${active.name} (${active.source})`,
            innerWidth,
          ),
        );
        if (active.path) {
          lines.push(
            truncateToWidth(
              `  ${this.theme.fg("footerText", "Path:")} ${active.path}`,
              innerWidth,
            ),
          );
        }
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

  private renderPreviewLines(innerWidth: number): string[] {
    const lines: string[] = [];
    if (this.previewPath) {
      lines.push(
        truncateToWidth(
          `${this.theme.fg("footerText", "Path:")} ${this.previewPath}`,
          innerWidth,
        ),
      );
      lines.push(
        this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))),
      );
    }
    const content = this.previewContent || "(No SKILL.md content available)";
    const rawLines = content.split(/\r?\n/).slice(0, 16);
    for (const rawLine of rawLines) {
      for (const wrapped of wrapTextWithAnsi(rawLine, innerWidth)) {
        lines.push(wrapped);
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

  private renderCreateLines(innerWidth: number): string[] {
    const lines: string[] = [];
    const activeField = this.getCreateField();

    const row = (
      field: CreateFieldId,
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

    row("slug", "Slug", this.createSlug || this.theme.fg("footerText", "<slug>"));
    row(
      "title",
      "Title",
      this.createTitle || this.theme.fg("footerText", "(optional)"),
    );
    row(
      "description",
      "Description",
      this.createDescription || this.theme.fg("footerText", "(optional)"),
    );
    row(
      "content",
      "Content",
      this.createContent || this.theme.fg("footerText", "# Instructions..."),
    );

    const saveFocused = activeField === "save";
    lines.push(
      saveFocused
        ? this.theme.fg("diffAdd", "❯ [ Create Skill ]", { bold: true })
        : "  [ Create Skill ]",
    );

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
      this.onClose?.();
      return;
    }

    if (isUpKey(data) || data === "k") {
      if (this.skills.length > 0) {
        this.selectedIndex =
          this.selectedIndex === 0
            ? this.skills.length - 1
            : this.selectedIndex - 1;
        this.invalidate();
      }
      return;
    }

    if (isDownKey(data) || data === "j") {
      if (this.skills.length > 0) {
        this.selectedIndex =
          this.selectedIndex >= this.skills.length - 1
            ? 0
            : this.selectedIndex + 1;
        this.invalidate();
      }
      return;
    }

    if (isEnterKey(data) || data === "p" || data === "P") {
      const selected = this.getSelectedSkill();
      if (selected) {
        void this.openPreview(selected);
      }
      return;
    }

    if (data === "t" || data === "T" || data === " ") {
      const selected = this.getSelectedSkill();
      if (selected) {
        void this.toggleSkill(selected);
      }
      return;
    }

    if (data === "i" || data === "I") {
      const selected = this.getSelectedSkill();
      if (selected) {
        this.insertSkill(selected);
      }
      return;
    }

    if (data === "c" || data === "C" || data === "n" || data === "N") {
      this.openCreateForm();
      return;
    }

    if (
      data === "x" ||
      data === "X" ||
      piMatchesKey(data, "delete")
    ) {
      const selected = this.getSelectedSkill();
      if (selected) {
        void this.deleteSkill(selected.slug);
      }
    }
  }

  private handlePreviewInput(data: string): void {
    if (isEscapeKey(data) || data === "q" || data === "Q" || isEnterKey(data)) {
      this.mode = "list";
      this.invalidate();
      return;
    }

    if (data === "i" || data === "I") {
      const selected = this.getSelectedSkill();
      if (selected) {
        this.insertSkill(selected);
      }
      return;
    }

    if (data === "t" || data === "T" || data === " ") {
      const selected = this.getSelectedSkill();
      if (selected) {
        void this.toggleSkill(selected);
      }
    }
  }

  private handleCreateInput(data: string): void {
    if (isEscapeKey(data)) {
      this.handleEscape();
      return;
    }

    if (piMatchesKey(data, "ctrl+s")) {
      void this.saveCreatedSkill();
      return;
    }

    if (isUpKey(data) || isShiftTabKey(data)) {
      this.createFieldIndex =
        this.createFieldIndex === 0
          ? CREATE_FIELDS.length - 1
          : this.createFieldIndex - 1;
      this.invalidate();
      return;
    }

    if (isDownKey(data) || isTabKey(data)) {
      this.createFieldIndex =
        this.createFieldIndex >= CREATE_FIELDS.length - 1
          ? 0
          : this.createFieldIndex + 1;
      this.invalidate();
      return;
    }

    const field = this.getCreateField();
    if (field === "save") {
      if (isEnterKey(data) || data === " ") {
        void this.saveCreatedSkill();
      }
      return;
    }

    if (isEnterKey(data)) {
      this.createFieldIndex = Math.min(
        CREATE_FIELDS.length - 1,
        this.createFieldIndex + 1,
      );
      this.invalidate();
    }
  }

  private applyCreateEdit(
    field: CreateFieldId,
    op: "append" | "backspace",
    text: string,
  ): void {
    const update = (current: string): string =>
      op === "backspace" ? popLastCodePoint(current) : `${current}${text}`;

    if (field === "slug") {
      this.createSlug = update(this.createSlug);
    } else if (field === "title") {
      this.createTitle = update(this.createTitle);
    } else if (field === "description") {
      this.createDescription = update(this.createDescription);
    } else if (field === "content") {
      this.createContent = update(this.createContent);
    }
  }

  private openCreateForm(): void {
    this.mode = "create";
    this.createFieldIndex = 0;
    this.createSlug = "";
    this.createTitle = "";
    this.createDescription = "";
    this.createContent = "";
    this.statusMessage = "";
    this.statusIsError = false;
    this.invalidate();
  }

  private async openPreview(skill: SkillsDrawerItem): Promise<void> {
    this.previewSlug = skill.slug;
    this.previewPath = skill.path ?? "";
    this.previewContent = skill.content ?? "";
    this.mode = "preview";
    this.invalidate();

    if (!this.hostClient) {
      return;
    }

    try {
      const res = await this.hostClient.manageSkills({
        action: "inspect",
        slug: skill.slug,
      });
      if (res.found === false) {
        this.previewContent = `Skill '${skill.slug}' not found on disk.`;
      } else {
        this.previewContent =
          typeof res.content === "string"
            ? res.content
            : this.previewContent;
        this.previewPath =
          typeof res.path === "string"
            ? res.path
            : typeof res.filePath === "string"
              ? res.filePath
              : this.previewPath;
      }
      this.invalidate();
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private async toggleSkill(skill: SkillsDrawerItem): Promise<void> {
    const nextEnabled = !skill.enabled;
    if (!this.hostClient) {
      this.skills = this.skills.map((s) =>
        s.slug === skill.slug ? { ...s, enabled: nextEnabled } : s,
      );
      this.setStatus(
        `Skill ${skill.slug} ${nextEnabled ? "enabled" : "disabled"}`,
        false,
      );
      return;
    }

    try {
      await this.hostClient.manageSkills({
        action: "toggle",
        slug: skill.slug,
        enabled: nextEnabled,
      });
      await this.refreshFromHost();
      await this.onSkillsChanged?.();
      this.setStatus(
        `Skill ${skill.slug} ${nextEnabled ? "enabled" : "disabled"}`,
        false,
      );
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private insertSkill(skill: SkillsDrawerItem): void {
    const result = this.onInsertSkill?.(skill.slug);
    if (result && typeof (result as Promise<void>).then === "function") {
      void result.then(() => {
        this.onClose?.();
      });
      return;
    }
    this.onClose?.();
  }

  private async saveCreatedSkill(): Promise<void> {
    const slug = this.createSlug.trim();
    const content = this.createContent.trim();
    if (!slug || !content) {
      this.setStatus("Slug and Content are required", true);
      return;
    }
    const title = this.createTitle.trim() || slug;
    const description = this.createDescription.trim();

    if (!this.hostClient) {
      this.skills = [
        ...this.skills,
        {
          slug,
          name: title,
          ...(description ? { description } : {}),
          source: "synthesized",
          enabled: true,
          content,
        },
      ];
      this.mode = "list";
      this.selectedIndex = this.skills.length - 1;
      this.setStatus(`Created skill ${slug} (local)`, false);
      return;
    }

    try {
      await this.hostClient.manageSkills({
        action: "create",
        slug,
        source: content,
        payload: {
          slug,
          title,
          ...(description ? { description } : {}),
          content,
        },
      });
      this.mode = "list";
      await this.refreshFromHost();
      const idx = this.skills.findIndex((s) => s.slug === slug);
      if (idx >= 0) {
        this.selectedIndex = idx;
      }
      await this.onSkillsChanged?.();
      this.setStatus(`Created skill ${slug}`, false);
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private async deleteSkill(slug: string): Promise<void> {
    if (!this.hostClient) {
      this.skills = this.skills.filter((s) => s.slug !== slug);
      if (this.selectedIndex >= this.skills.length) {
        this.selectedIndex = Math.max(0, this.skills.length - 1);
      }
      this.setStatus(`Removed skill ${slug}`, false);
      return;
    }

    try {
      await this.hostClient.manageSkills({
        action: "remove",
        slug,
      });
      await this.refreshFromHost();
      await this.onSkillsChanged?.();
      this.setStatus(`Removed skill ${slug}`, false);
    } catch (error) {
      this.setStatus(
        error instanceof Error ? error.message : String(error),
        true,
      );
    }
  }

  private setStatus(message: string, isError: boolean): void {
    this.statusMessage = message;
    this.statusIsError = isError;
    this.invalidate();
  }
}
