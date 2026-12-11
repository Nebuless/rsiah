import type { HarsiHostClient } from "@harsi/core";
import {
  BUILTIN_ROLE_DEFINITIONS,
  DEFAULT_PARENT_TOOL_CEILING,
  deriveReplPermissions,
  discoverRoles,
  evaluateCapabilitySelectors,
  type ResolvedRoleProfile,
  type RoleSource,
} from "@harsi/roles";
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

export interface RoleSwitcherOverlayOptions {
  readonly theme: ResolvedTheme;
  readonly hostClient?: HarsiHostClient;
  readonly currentRole?: string;
  readonly roles?: readonly ResolvedRoleProfile[];
  readonly piHome?: string;
  readonly repoDir?: string;
  readonly maxVisible?: number;
  readonly onSelect?: (role: ResolvedRoleProfile) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly onInvalidate?: () => void;
}

const SOURCE_ORDER: Record<RoleSource, number> = {
  project: 0,
  global: 1,
  builtin: 2,
};

export function buildBuiltinRoleProfiles(): ResolvedRoleProfile[] {
  return BUILTIN_ROLE_DEFINITIONS.map((def) => {
    let allowedTools = evaluateCapabilitySelectors(
      def.tools,
      DEFAULT_PARENT_TOOL_CEILING,
    );
    if (def.readOnly) {
      allowedTools = allowedTools.filter((t) => t !== "write" && t !== "edit");
    }
    const replPerms = deriveReplPermissions(allowedTools, undefined, undefined);
    const workspaceReadOnly =
      def.readOnly ||
      (!allowedTools.includes("write") && !allowedTools.includes("edit"));
    return {
      name: def.name,
      description: def.description,
      source: "builtin",
      allowedTools,
      allowedSkills: [...def.skills],
      allowedExtensions: [...def.extensions],
      allowedNamespaces: replPerms.allowedNamespaces,
      allowedReplTools: replPerms.allowedReplTools,
      deniedSkills: [],
      workspaceReadOnly,
      body: def.body,
    };
  });
}

function sortRoleProfiles(
  roles: readonly ResolvedRoleProfile[],
): ResolvedRoleProfile[] {
  return [...roles].sort(
    (a, b) =>
      SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] ||
      a.name.localeCompare(b.name),
  );
}

/**
 * Interactive role switcher overlay (`Ctrl+R` / `/role`).
 */
export class RoleSwitcherOverlay implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private readonly hostClient?: HarsiHostClient;
  private readonly maxVisible: number;
  private readonly onSelect?: (role: ResolvedRoleProfile) => void | Promise<void>;
  private readonly onClose?: () => void;
  private readonly onInvalidate?: () => void;

  private readonly piHome?: string;
  private readonly repoDir?: string;
  private currentRole?: string;
  private roles: ResolvedRoleProfile[];
  private filtered: ResolvedRoleProfile[] = [];
  private query = "";
  private selectedIndex = 0;
  private statusNote?: string;
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    onAppendText: (text) => this.appendQueryText(text),
    onBackspace: () => this.backspaceQueryText(),
    onKey: (key) => this.handleKeyInput(key),
  });

  constructor(options: RoleSwitcherOverlayOptions) {
    this.theme = options.theme;
    this.hostClient = options.hostClient;
    this.piHome = options.piHome;
    this.repoDir = options.repoDir;
    this.currentRole = options.currentRole;
    this.maxVisible = Math.max(3, options.maxVisible ?? 8);
    this.onSelect = options.onSelect;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    this.roles = sortRoleProfiles(options.roles ?? buildBuiltinRoleProfiles());
    this.refilter();
    this.selectCurrentRole();
  }

  async refreshFromDisk(options?: {
    readonly piHome?: string;
    readonly repoDir?: string;
  }): Promise<void> {
    const piHome = options?.piHome ?? this.piHome;
    if (!piHome) {
      return;
    }
    const repoDir = options?.repoDir ?? this.repoDir;
    try {
      const discovery = await discoverRoles({
        piHome,
        ...(repoDir ? { repoDir } : {}),
      });
      this.roles = sortRoleProfiles([...discovery.roles.values()]);
      this.refilter();
      this.selectCurrentRole();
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

  setRoles(roles: readonly ResolvedRoleProfile[]): void {
    this.roles = sortRoleProfiles(roles);
    this.refilter();
    this.selectCurrentRole();
    this.invalidate();
  }

  getRoles(): readonly ResolvedRoleProfile[] {
    return this.roles;
  }

  getFilteredRoles(): readonly ResolvedRoleProfile[] {
    return this.filtered;
  }

  getSelectedRole(): ResolvedRoleProfile | undefined {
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
      const selected = this.getSelectedRole();
      if (selected) {
        this.currentRole = selected.name;
        if (this.hostClient) {
          void this.hostClient.switchRole(selected.name);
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
        this.theme.fg("footerText", `  No roles match "${this.query}"`),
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
        const role = this.filtered[i];
        if (!role) {
          continue;
        }
        const selected = i === this.selectedIndex;
        const active = role.name === this.currentRole;
        const cursor = selected ? this.theme.fg("replCardAccent", "❯ ") : "  ";
        const sourceBadge = this.theme.fg("footerText", `[${role.source}]`);
        const accessBadge = role.workspaceReadOnly
          ? this.theme.fg("badgeSmall", "[read-only]")
          : this.theme.fg("badgeFrontier", "[read-write]");
        const activeBadge = active
          ? ` ${this.theme.fg("diffAdd", "● active")}`
          : "";
        const nameText = selected
          ? this.theme.fg("replCardAccent", role.name, { bold: true })
          : role.name;
        const modelText = role.model
          ? this.theme.fg("footerText", ` (${role.model})`)
          : "";
        bodyLines.push(
          truncateToWidth(
            `${cursor}${sourceBadge} ${accessBadge} ${nameText}${modelText}${activeBadge}`,
            innerWidth,
          ),
        );
      }

      const preview = this.getSelectedRole();
      if (preview) {
        bodyLines.push(
          this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))),
        );
        bodyLines.push(
          truncateToWidth(
            `${this.theme.fg("replCardAccent", "Ceiling preview:", { bold: true })} ${preview.description}`,
            innerWidth,
          ),
        );
        const toolsText =
          preview.allowedTools.length > 0
            ? preview.allowedTools.join(", ")
            : "none";
        const accessNote = preview.workspaceReadOnly
          ? " (workspace read-only)"
          : " (workspace read-write)";
        bodyLines.push(
          truncateToWidth(
            `  ${this.theme.fg("replCardAccent", "Tools:")} ${toolsText}${accessNote}`,
            innerWidth,
          ),
        );
        const skillsText =
          preview.allowedSkills.length > 0
            ? preview.allowedSkills.join(", ")
            : "none";
        const deniedSkillsText =
          preview.deniedSkills.length > 0
            ? ` (denied: ${preview.deniedSkills.join(", ")})`
            : "";
        bodyLines.push(
          truncateToWidth(
            `  ${this.theme.fg("replCardAccent", "Skills:")} ${skillsText}${deniedSkillsText}`,
            innerWidth,
          ),
        );
      }
    }

    return renderBoxedFrame({
      title: "Switch Role [Ctrl+R]",
      subtitle: `Active: ${this.currentRole ?? "(none)"} · global, project, and built-in roles`,
      bodyLines,
      footerHint: "Type to filter · ↑/↓ preview ceiling · Enter switch role · Esc close",
      width,
      theme: this.theme,
      borderRole: "overlayBorder",
    });
  }

  private selectCurrentRole(): void {
    if (!this.currentRole) {
      return;
    }
    const idx = this.filtered.findIndex((r) => r.name === this.currentRole);
    if (idx >= 0) {
      this.selectedIndex = idx;
    }
  }

  private refilter(): void {
    const q = this.query.trim();
    if (!q) {
      this.filtered = [...this.roles];
      this.selectedIndex = 0;
      return;
    }

    const lowerQuery = q.toLowerCase();
    const scored: { readonly role: ResolvedRoleProfile; readonly score: number }[] = [];
    for (const role of this.roles) {
      const hay = `${role.name} ${role.source} ${role.description} ${role.workspaceReadOnly ? "read-only" : "read-write"}`;
      const score = scoreFuzzyCandidate(lowerQuery, hay.toLowerCase(), 0);
      if (Number.isFinite(score)) {
        scored.push({ role, score });
      }
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        SOURCE_ORDER[a.role.source] - SOURCE_ORDER[b.role.source] ||
        a.role.name.localeCompare(b.role.name),
    );
    this.filtered = scored.map((s) => s.role);
    this.selectedIndex = 0;
  }
}
