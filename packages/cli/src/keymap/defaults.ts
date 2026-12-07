import type { KeyId } from "../tui-adapter.js";

export type KeyScope =
  | "global"
  | "replCard"
  | "overlay"
  | "editor"
  | "dashboard";

export const KEY_SCOPES: readonly KeyScope[] = [
  "global",
  "replCard",
  "overlay",
  "editor",
  "dashboard",
] as const;

export const HARSI_KEY_ACTIONS = [
  "palette.open",
  "checkpoint.open",
  "toggleTelemetryRail",
  "repl.togglePython",
  "repl.toggleDiff",
  "repl.toggleSpillover",
  "overlay.dismiss",
  "autocomplete.accept",
  "cycleRole",
  "cycleReasoning",
  "agent.steer",
  "agent.stop",
  "agent.retry",
] as const;

export type HarsiKeyAction = (typeof HARSI_KEY_ACTIONS)[number];

export interface KeybindingDefinition {
  readonly action: HarsiKeyAction;
  readonly defaultKeys: readonly KeyId[];
  readonly scope: KeyScope;
  readonly scopes: readonly KeyScope[];
  readonly description: string;
}

export const DEFAULT_KEYMAP_DEFINITIONS: Readonly<
  Record<HarsiKeyAction, KeybindingDefinition>
> = {
  "palette.open": {
    action: "palette.open",
    defaultKeys: ["ctrl+p"],
    scope: "global",
    scopes: ["global"],
    description: "Open Command Palette overlay",
  },
  "checkpoint.open": {
    action: "checkpoint.open",
    defaultKeys: ["ctrl+k"],
    scope: "global",
    scopes: ["global"],
    description: "Open pending Tier 2 / workflow checkpoint approval overlay",
  },
  toggleTelemetryRail: {
    action: "toggleTelemetryRail",
    defaultKeys: ["ctrl+b"],
    scope: "global",
    scopes: ["global"],
    description: "Toggle collapsible right-hand Telemetry Rail",
  },
  "repl.togglePython": {
    action: "repl.togglePython",
    defaultKeys: ["e"],
    scope: "replCard",
    scopes: ["replCard"],
    description: "Toggle raw Python + stdout expansion",
  },
  "repl.toggleDiff": {
    action: "repl.toggleDiff",
    defaultKeys: ["d"],
    scope: "replCard",
    scopes: ["replCard"],
    description: "Toggle inline unified diff view",
  },
  "repl.toggleSpillover": {
    action: "repl.toggleSpillover",
    defaultKeys: ["o"],
    scope: "replCard",
    scopes: ["replCard"],
    description: "Preview _last_out spillover buffer",
  },
  "overlay.dismiss": {
    action: "overlay.dismiss",
    defaultKeys: ["escape"],
    scope: "overlay",
    scopes: ["overlay", "dashboard"],
    description: "Pop top overlay or return to Main Chat",
  },
  "autocomplete.accept": {
    action: "autocomplete.accept",
    defaultKeys: ["tab"],
    scope: "editor",
    scopes: ["editor"],
    description: "Accept highlighted completion or open argument SelectList",
  },
  cycleRole: {
    action: "cycleRole",
    defaultKeys: ["shift+tab"],
    scope: "global",
    scopes: ["global"],
    description: "Cycle quick roles",
  },
  cycleReasoning: {
    action: "cycleReasoning",
    defaultKeys: ["ctrl+t"],
    scope: "global",
    scopes: ["global"],
    description: "Cycle reasoning levels",
  },
  "agent.steer": {
    action: "agent.steer",
    defaultKeys: ["s"],
    scope: "dashboard",
    scopes: ["dashboard"],
    description: "Steer selected subagent",
  },
  "agent.stop": {
    action: "agent.stop",
    defaultKeys: ["x"],
    scope: "dashboard",
    scopes: ["dashboard"],
    description: "Abort selected subagent",
  },
  "agent.retry": {
    action: "agent.retry",
    defaultKeys: ["r"],
    scope: "dashboard",
    scopes: ["dashboard"],
    description: "Retry selected subagent",
  },
};
