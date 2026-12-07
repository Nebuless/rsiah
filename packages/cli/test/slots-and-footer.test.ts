import type { HostStatusSnapshot, HostTaskGraphSnapshot } from "@harsi/core";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_THEMES,
  HeaderPillBar,
  StatusFooter,
  TuiSlotRegistry,
  compileTheme,
  createDefaultHostStatus,
  createEmptyTaskGraph,
  stripTerminalSequences,
  visibleWidth,
} from "../src/index.js";

describe("TuiSlotRegistry, HeaderPillBar, and StatusFooter", () => {
  it("registers all four slot types, sorts deterministically by (priority, id), and cleans up via disposers", () => {
    const registry = new TuiSlotRegistry();
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"]);
    const status = createDefaultHostStatus();
    const taskGraph = createEmptyTaskGraph();

    const disposeFooterB = registry.registerFooterSegment({
      id: "seg-b",
      priority: 10,
      render: () => "B",
    });
    const disposeFooterA = registry.registerFooterSegment({
      id: "seg-a",
      priority: 10,
      render: () => "A",
    });
    const disposeFooterFirst = registry.registerFooterSegment({
      id: "seg-z",
      priority: 1,
      render: () => "Z",
    });

    expect(registry.getFooterSegments().map((s) => s.id)).toEqual([
      "seg-z",
      "seg-a",
      "seg-b",
    ]);

    const disposePill2 = registry.registerHeaderPill({
      id: "pill-2",
      priority: 20,
      render: () => "[p2]",
    });
    const disposePill1 = registry.registerHeaderPill({
      id: "pill-1",
      priority: 5,
      render: () => "[p1]",
    });
    expect(registry.getHeaderPills().map((p) => p.id)).toEqual([
      "pill-1",
      "pill-2",
    ]);

    const disposeTool2 = registry.registerToolRenderer({
      id: "repl-fallback",
      toolName: "repl_exec",
      priority: 50,
      render: () => ["fallback"],
    });
    const disposeTool1 = registry.registerToolRenderer({
      id: "repl-primary",
      toolName: "repl_exec",
      priority: 5,
      render: () => ["primary"],
    });
    expect(registry.getToolRenderer("repl_exec")?.id).toBe("repl-primary");
    expect(
      registry.getToolRenderer("repl_exec")?.render({
        toolName: "repl_exec",
        args: {},
        theme,
        width: 80,
      }),
    ).toEqual(["primary"]);

    const disposeCmd = registry.registerSlashCommand({
      name: "sim",
      description: "Inspect SIM records",
      priority: 10,
      execute: () => {},
    });
    expect(registry.getSlashCommand("/sim")?.description).toBe("Inspect SIM records");

    // Dispose via .dispose() and callable disposer()
    disposeFooterA.dispose();
    disposeFooterFirst();
    disposePill1.dispose();
    disposeTool1.dispose();
    disposeCmd.dispose();

    expect(registry.getFooterSegments().map((s) => s.id)).toEqual(["seg-b"]);
    expect(registry.getHeaderPills().map((p) => p.id)).toEqual(["pill-2"]);
    expect(registry.getToolRenderer("repl_exec")?.id).toBe("repl-fallback");
    expect(registry.getSlashCommand("sim")).toBeUndefined();

    // Clean up remaining
    disposeFooterB.dispose();
    disposePill2.dispose();
    disposeTool2.dispose();
    expect(
      registry
        .getFooterSegments()
        .map((s) => s.render({ status, taskGraph, theme, width: 80 })),
    ).toEqual([]);
  });

  it("renders all status footer segments, sandbox disabled warning, RSI PAUSED, checkpoint badge, and diagnostic strip", () => {
    const registry = new TuiSlotRegistry();
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");

    registry.registerHeaderPill({
      id: "workspace",
      priority: 10,
      render: ({ theme: t }) => t.fg("replCardAccent", "[ws: harsi]"),
    });
    registry.registerFooterSegment({
      id: "custom-branch",
      priority: 10,
      align: "left",
      render: ({ theme: t }) => t.fg("diffAdd", "branch:main"),
    });

    const status: HostStatusSnapshot = {
      role: "coder",
      model: "claude-sonnet-4",
      modelProfile: "frontier",
      harnessSha: "abcdef123456",
      sessionOverlayCount: 3,
      sandboxMode: "disabled",
      rsiPaused: true,
      usageUsd: 0.42,
      contextTokens: 12450,
      diagnostics: ["theme.json: unknown role foo"],
    };

    const taskGraph: HostTaskGraphSnapshot = {
      nodes: [
        {
          id: "chk-1",
          kind: "checkpoint",
          label: "Approve Tier 2 edit",
          status: "waiting_checkpoint",
          startedAt: Date.now(),
        },
      ],
    };

    const headerBar = new HeaderPillBar({ status, taskGraph, theme }, registry);
    const footer = new StatusFooter({ status, taskGraph, theme }, registry);

    const headerLines = headerBar.render(120);
    expect(headerLines).toHaveLength(1);
    const plainHeader = stripTerminalSequences(headerLines[0] ?? "");
    expect(plainHeader).toContain("[role: coder]");
    expect(plainHeader).toContain("[sandbox: DISABLED]");
    expect(plainHeader).toContain("[ws: harsi]");

    const footerLines = footer.render(160);
    expect(footerLines).toHaveLength(2);
    const plainDiag = stripTerminalSequences(footerLines[0] ?? "");
    const plainFooter = stripTerminalSequences(footerLines[1] ?? "");

    expect(plainDiag).toContain("! theme.json: unknown role foo");
    expect(plainFooter).toContain("claude-sonnet-4 [frontier]");
    expect(plainFooter).toContain("harness@abcdef1 (+3 notes)");
    expect(plainFooter).toContain("WARN: SANDBOX DISABLED");
    expect(plainFooter).toContain("RSI PAUSED");
    expect(plainFooter).toContain("CHECKPOINT [Ctrl+K]");
    expect(plainFooter).toContain("branch:main");
    expect(plainFooter).toContain("12.4k tok | $0.42");

    // Verify red ANSI warning color is present for sandbox disabled + diagnostic error
    expect(footerLines[0]).toContain(theme.roleColor("diagnosticError").fgAnsi);
    expect(footerLines[1]).toContain(theme.roleColor("diagnosticError").fgAnsi);

    // Narrow width safety: never exceed width
    for (const width of [40, 80, 120]) {
      for (const line of [...headerBar.render(width), ...footer.render(width)]) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    // Non-hex harnessSha labels (e.g. "uncommitted") must NOT be mid-word truncated
    const uncommittedFooter = new StatusFooter(
      {
        status: { ...status, harnessSha: "uncommitted", sessionOverlayCount: 0 },
        taskGraph,
        theme,
      },
      registry,
    );
    const uncommittedPlain = stripTerminalSequences(
      uncommittedFooter.render(160)[1] ?? "",
    );
    expect(uncommittedPlain).toContain("harness@uncommitted");
    expect(uncommittedPlain).not.toContain("harness@uncommi ");
  });
});
