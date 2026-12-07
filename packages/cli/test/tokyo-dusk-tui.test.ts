import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AssistantMessage,
  ConversationId,
  EntryId,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  Message,
  ToolResultMessage,
} from "@harsi/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HARSI_MIDNIGHT_THEME,
  HarsiTuiApp,
  TELEMETRY_RAIL_WIDTH,
  TelemetryRailComponent,
  ThemeManager,
  VirtualTerminal,
  stripTerminalSequences,
  visibleWidth,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-tokyo-dusk-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeStatus(overrides: Partial<HostStatusSnapshot> = {}): HostStatusSnapshot {
  return {
    role: "developer",
    model: "claude-sonnet-4",
    modelProfile: "frontier",
    thinkingLevel: "high",
    harnessSha: "abc1234",
    sessionOverlayCount: 2,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0.04,
    contextTokens: 14_200,
    diagnostics: [],
    ...overrides,
  };
}

describe("Tokyo Dusk Pill-Composer & Telemetry Rail (HARS-9)", () => {
  it("uses Tokyo Dusk palette tokens as the default harsi-midnight theme", () => {
    expect(HARSI_MIDNIGHT_THEME.vars.canvas).toBe("#11131e");
    expect(HARSI_MIDNIGHT_THEME.vars.surface).toBe("#181b2a");
    expect(HARSI_MIDNIGHT_THEME.vars.surfaceHi).toBe("#21263b");
    expect(HARSI_MIDNIGHT_THEME.vars.border).toBe("#2d3450");
    expect(HARSI_MIDNIGHT_THEME.vars.text).toBe("#c0caf5");
    expect(HARSI_MIDNIGHT_THEME.vars.muted).toBe("#7982a9");
    expect(HARSI_MIDNIGHT_THEME.vars.dim).toBe("#515a7d");
    expect(HARSI_MIDNIGHT_THEME.vars.accent).toBe("#7aa2f7");
    expect(HARSI_MIDNIGHT_THEME.vars.accent2).toBe("#bb9af7");
    expect(HARSI_MIDNIGHT_THEME.vars.ok).toBe("#73daca");
    expect(HARSI_MIDNIGHT_THEME.vars.warn).toBe("#e0af68");
    expect(HARSI_MIDNIGHT_THEME.vars.err).toBe("#f7768e");
  });

  it("renders the idle Welcome Card with 2ch breathing margin and hides it once messages arrive", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 28 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
      initialStatus: makeStatus(),
    });

    app.start();
    try {
      const idleLines = terminal.getVisibleText().split(/\r?\n/);
      // Every non-empty top-level line starts with a 2-space outer breathing margin
      const nonEmptyIdle = idleLines.filter((l) => l.trim().length > 0);
      expect(nonEmptyIdle.length).toBeGreaterThan(0);
      for (const line of nonEmptyIdle) {
        expect(line.startsWith("  ")).toBe(true);
      }

      const idleText = terminal.getVisibleText();
      expect(idleText).toContain("◈ harsi");
      expect(idleText).toContain("SESSION");
      expect(idleText).toContain("claude-sonnet-4 [frontier]");
      expect(idleText).toContain("reasoning:high");
      expect(idleText).toContain("SHORTCUTS");
      expect(idleText).toContain("Ctrl+B");
      expect(idleText).toContain("Ctrl+P");
      expect(idleText).toContain("Ctrl+K");
      // Rounded pill composer frame & header hints
      expect(idleText).toContain("╭─");
      expect(idleText).toContain("╰─");
      expect(idleText).toContain("❯");
      expect(idleText).toContain("^P palette");
      expect(idleText).toContain("^K ckpt");
      expect(idleText).toContain("^W wf");
      expect(idleText).toContain("^B rail");

      // First message replaces the Welcome Card with transcript items
      terminal.clearOutput();
      const msg: Message = {
        role: "user",
        content: "Inspect src/app.ts",
        timestamp: Date.now(),
      };
      app.updateConversation({
        conversationId: 1 as ConversationId,
        entries: [{ id: 1 as EntryId, message: msg }],
        nestedTools: [],
      });
      terminal.clearOutput();
      app.renderNow(true);

      const activeText = terminal.getVisibleText();
      expect(activeText).not.toContain("SHORTCUTS");
      expect(activeText).toContain("● Inspect src/app.ts");
      for (const line of app.renderMainLines(120)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(120);
      }
    } finally {
      app.stop();
    }
  });

  it("toggles the Telemetry Rail with Ctrl+B between collapsed dock pills and expanded side-by-side rail", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 128, rows: 30 });
    const taskGraph: HostTaskGraphSnapshot = {
      nodes: [
        {
          id: "wf-1",
          kind: "workflow",
          label: "Audit auth",
          status: "running",
          startedAt: Date.now(),
        },
        {
          id: "ckpt-1",
          kind: "checkpoint",
          label: "Approve Tier 2 edit",
          status: "waiting_checkpoint",
          startedAt: Date.now(),
        },
      ],
    };

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
      initialStatus: makeStatus(),
      initialTaskGraph: taskGraph,
      initialAutocompleteIndex: {
        commands: ["/model", "/role"],
        workflows: ["audit-auth"],
        skills: ["security-audit", "repo-audit"],
        roles: ["developer"],
        workspaceFiles: [],
        engramTopics: [],
      },
    });

    app.start();
    try {
      // Collapsed by default -> dock pills shown inside composer bottom bar
      expect(app.isTelemetryRailOpen()).toBe(false);
      const collapsedText = terminal.getVisibleText();
      expect(collapsedText).toContain("[ctx 14.2k]");
      expect(collapsedText).toContain("[rsi +2]");
      expect(collapsedText).toContain("[wf 1]");
      expect(collapsedText).toContain("[ckpt 1]");
      expect(collapsedText).toContain("^B Rail ▸");
      expect(collapsedText).not.toContain("TELEMETRY RAIL");

      // Press Ctrl+B -> Telemetry Rail expands side-by-side & duplicate composer pills hide
      terminal.sendInput("\x02");
      expect(app.isTelemetryRailOpen()).toBe(true);
      const expandedLines = app.renderMainLines(128);
      for (const line of expandedLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(128);
      }
      terminal.clearOutput();
      app.renderNow(true);
      const expandedText = terminal.getVisibleText();
      expect(expandedText).toContain("TELEMETRY RAIL");
      expect(expandedText).toContain("CONTEXT CACHE");
      expect(expandedText).toContain("14.2k tok");
      expect(expandedText).toContain("RSI OVERLAYS (2)");
      expect(expandedText).toContain("WORKFLOWS & TASKS");
      expect(expandedText).toContain("SKILLS (2)");
      expect(expandedText).toContain("security-audit");
      expect(expandedText).toContain("^B Hide Rail");
      expect(expandedText).not.toContain("[ctx 14.2k]");
      expect(expandedText).not.toContain("[rsi +2]");

      // Press Ctrl+B again -> collapses cleanly back to dock pills
      terminal.sendInput("\x02");
      expect(app.isTelemetryRailOpen()).toBe(false);
      terminal.clearOutput();
      app.renderNow(true);
      const recollapsedText = terminal.getVisibleText();
      expect(recollapsedText).toContain("[ctx 14.2k]");
      expect(recollapsedText).not.toContain("TELEMETRY RAIL");
    } finally {
      app.stop();
    }
  });

  it("auto-collapses the Telemetry Rail at narrow widths (width = 80) without line overflow", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 80, rows: 24 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
      initialStatus: makeStatus({ rsiPaused: true }),
    });

    app.start();
    try {
      // Request rail open on a 80-col terminal -> auto-collapsed in layout
      terminal.sendInput("\x02");
      expect(app.isTelemetryRailOpen()).toBe(true);

      const lines = app.renderMainLines(80);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(80);
      }

      terminal.clearOutput();
      app.renderNow(true);
      const visible = terminal.getVisibleText();
      expect(visible).not.toContain("TELEMETRY RAIL");
      // Falls back to composer dock pills when auto-collapsed
      expect(visible).toContain("[ctx 14.2k]");
    } finally {
      app.stop();
    }
  });

  it("renders 2ch timeline markers (●, ◆, ◈, ○) across user, REPL card, system, and assistant turns", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const convId = 1 as ConversationId;
    const toolResultMsg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "repl_exec",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: Date.now(),
      details: {
        nestedCalls: [
          {
            id: "nt-1",
            name: "fs.read",
            status: "ok",
            arguments: { path: "src/app.ts" },
            durationMs: 12,
          },
        ],
      },
    };

    const toolCallAssistant: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4",
      usage: {
        input: 100,
        output: 30,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 130,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
      content: [
        {
          type: "toolCall",
          id: "tc-1",
          name: "repl_exec",
          arguments: { code: "fs.read('src/app.ts')" },
        },
      ],
    };

    const replyAssistant: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4",
      usage: {
        input: 120,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 140,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "All checks look healthy." }],
    };

    const conversation: HostConversationUpdate = {
      conversationId: convId,
      entries: [
        {
          id: 1 as EntryId,
          message: {
            role: "user",
            content: "Check status",
            timestamp: Date.now(),
          },
        },
        {
          id: 2 as EntryId,
          message: toolCallAssistant,
        },
        {
          id: 3 as EntryId,
          message: toolResultMsg,
        },
        {
          id: 4 as EntryId,
          message: replyAssistant,
        },
      ],
      nestedTools: [
        { callId: "tc-1", name: "fs.read", status: "ok" },
      ],
    };

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
      initialStatus: makeStatus(),
      initialConversation: conversation,
    });

    app.start();
    try {
      app.getTranscript().addNotice("RSI overlay applied", "notice-1");
      app.renderNow(true);

      const visible = terminal.getVisibleText();
      expect(visible).toContain("  ● Check status");
      expect(visible).toContain("  ◆ ▎");
      expect(visible).toContain("  ◈ ▎ [system] RSI overlay applied");
      expect(visible).toContain("  ○ All checks look healthy.");
    } finally {
      app.stop();
    }
  });

  it("pins composer and footer to the bottom of a tall terminal viewport and preserves skill scope badges", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 40 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
      initialStatus: makeStatus(),
    });

    app.start();
    try {
      const lines = terminal
        .getVisibleText()
        .split(/\r?\n/)
        .map((line: string) => line.trimEnd());
      expect(lines.length).toBe(40);
      expect(lines[0]).toContain("harsi");
      // Footer sits on the last row and composer bottom border sits directly above it
      expect(lines[39]).toContain("harness@abc1234");
      expect(lines[38]).toContain("╰");
      expect(lines[37]).toContain("Enter");
    } finally {
      app.stop();
    }

    const theme = new ThemeManager(piHome).theme;
    const emptyGraph: HostTaskGraphSnapshot = { nodes: [] };
    const rail = new TelemetryRailComponent({
      status: makeStatus(),
      taskGraph: emptyGraph,
      theme,
      skills: [{ slug: "design-taste-frontend", scope: "P" }],
    });
    const renderedRail = stripTerminalSequences(
      rail.render(TELEMETRY_RAIL_WIDTH).join("\n"),
    );
    expect(renderedRail).toContain("[P]");
    expect(renderedRail).not.toContain("design-taste-frontend [");
  });
});
