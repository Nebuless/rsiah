/** Real component insertion, masking, navigation and same-frame transports. Authority: approved C1–C5 in specs/hars-28/request.md. */

import { oracleProperty } from "@tanstack/oracles";

import {
  type MenuPostDisposeObservation,
  type MenuStepObservation,
  SELECTION_TRACKING_MENUS,
  sanitizeIndependentSingleLine,
  resolveMenuPlan,
  modelMenuSequence,
  runMenuDriver,
  menuHistoryArb,
  makeConstructedStep,
  appendStepsPreservingBase,
  appendCustomProviderApiKeySteps
} from "./menu-input-paste.support.js";

export const menuInputPasteProperty = oracleProperty({
  id: "menu-input-paste:text-and-nontext-components-chunk-invariance",
  law: {
    statement:
      "For every text-entry menu, EditorBar, and non-text overlay/dashboard, ordinary unframed keyboard input and complete framed paste preserve text, masking and normal navigation; framed payloads cannot trigger actions, split markers remain safe within the approved 100ms initial window, and non-text components ignore framed paste.",
    authority: "Canonical C1, C2, C3, C4, C5 user requirements.",
    limits:
      "Runs components directly under useOracleClock() virtual timers with an maintainer-approved100ms initial-marker window; real TTY raw-stdin ProcessTerminal is outside direct component calls.",
  },
  owns: [
    "src/components/editor-bar.ts#hasAutocomplete",
    "src/components/editor-bar.ts#closeAutocomplete",
    "src/components/editor-bar.ts#forwardWrappedPaste",
    "src/components/editor-bar.ts#requestRender",
    "src/components/editor-bar.ts#onKey",
    "src/dashboards/context-inspector.ts#onKey",
    "src/dashboards/sim-inspector.ts#onKey",
    "src/dashboards/workflow-dashboard.ts#onKey",
    "src/overlays/theme-picker.ts#onKey",
    "src/overlays/help-overlay.ts#onAppendText",
    "src/overlays/help-overlay.ts#onBackspace",
    "src/overlays/help-overlay.ts#onKey",
    "src/overlays/sessions-overlay.ts#onAppendText",
    "src/overlays/sessions-overlay.ts#onBackspace",
    "src/overlays/sessions-overlay.ts#onKey",
    "src/overlays/role-switcher.ts#onAppendText",
    "src/overlays/role-switcher.ts#onBackspace",
    "src/overlays/role-switcher.ts#onKey",
    "src/overlays/model-switcher.ts#onAppendText",
    "src/overlays/model-switcher.ts#onBackspace",
    "src/overlays/model-switcher.ts#onKey",
    "src/overlays/command-palette.ts#onAppendText",
    "src/overlays/command-palette.ts#onBackspace",
    "src/overlays/command-palette.ts#onKey",
    "src/overlays/checkpoint-modal.ts#isTextActive",
    "src/overlays/checkpoint-modal.ts#onAppendText",
    "src/overlays/checkpoint-modal.ts#onBackspace",
    "src/overlays/checkpoint-modal.ts#onKey",
    "src/dashboards/agents-dashboard.ts#isTextActive",
    "src/dashboards/agents-dashboard.ts#onAppendText",
    "src/dashboards/agents-dashboard.ts#onBackspace",
    "src/dashboards/agents-dashboard.ts#onKey",
    "src/drawers/skills-drawer.ts#isTextActive",
    "src/drawers/skills-drawer.ts#onAppendText",
    "src/drawers/skills-drawer.ts#onBackspace",
    "src/drawers/skills-drawer.ts#onKey",
    "src/drawers/custom-provider-drawer.ts#isTextActive",
    "src/drawers/custom-provider-drawer.ts#onAppendText",
    "src/drawers/custom-provider-drawer.ts#onBackspace",
    "src/drawers/custom-provider-drawer.ts#onKey",
    "src/overlays/bracketed-paste.ts",
    "src/overlays/menu-input-adapter.ts",
    "src/drawers/custom-provider-drawer.ts#CustomProviderDrawer.handleInput",
    "src/drawers/custom-provider-drawer.ts#CustomProviderDrawer.isTextInputActive",
    "src/drawers/custom-provider-drawer.ts#CustomProviderDrawer.appendFormText",
    "src/drawers/custom-provider-drawer.ts#CustomProviderDrawer.backspaceFormText",
    "src/drawers/custom-provider-drawer.ts#CustomProviderDrawer.applyTextEdit",
    "src/drawers/custom-provider-drawer.ts#CustomProviderDrawer.dispose",
    "src/drawers/skills-drawer.ts#SkillsDrawer.handleInput",
    "src/drawers/skills-drawer.ts#SkillsDrawer.isTextInputActive",
    "src/drawers/skills-drawer.ts#SkillsDrawer.appendCreateText",
    "src/drawers/skills-drawer.ts#SkillsDrawer.backspaceCreateText",
    "src/drawers/skills-drawer.ts#SkillsDrawer.applyCreateEdit",
    "src/drawers/skills-drawer.ts#SkillsDrawer.dispose",
    "src/overlays/command-palette.ts#CommandPaletteOverlay.handleInput",
    "src/overlays/command-palette.ts#CommandPaletteOverlay.appendQueryText",
    "src/overlays/command-palette.ts#CommandPaletteOverlay.backspaceQueryText",
    "src/overlays/command-palette.ts#CommandPaletteOverlay.flushPendingInput",
    "src/overlays/command-palette.ts#CommandPaletteOverlay.dispose",
    "src/overlays/model-switcher.ts#ModelSwitcherOverlay.handleInput",
    "src/overlays/model-switcher.ts#ModelSwitcherOverlay.appendQueryText",
    "src/overlays/model-switcher.ts#ModelSwitcherOverlay.backspaceQueryText",
    "src/overlays/model-switcher.ts#ModelSwitcherOverlay.flushPendingInput",
    "src/overlays/model-switcher.ts#ModelSwitcherOverlay.dispose",
    "src/overlays/role-switcher.ts#RoleSwitcherOverlay.handleInput",
    "src/overlays/role-switcher.ts#RoleSwitcherOverlay.appendQueryText",
    "src/overlays/role-switcher.ts#RoleSwitcherOverlay.backspaceQueryText",
    "src/overlays/role-switcher.ts#RoleSwitcherOverlay.flushPendingInput",
    "src/overlays/role-switcher.ts#RoleSwitcherOverlay.dispose",
    "src/overlays/checkpoint-modal.ts#CheckpointModal.handleInput",
    "src/overlays/checkpoint-modal.ts#CheckpointModal.isTextInputActive",
    "src/overlays/checkpoint-modal.ts#CheckpointModal.appendEditText",
    "src/overlays/checkpoint-modal.ts#CheckpointModal.backspaceEditText",
    "src/overlays/checkpoint-modal.ts#CheckpointModal.dispose",
    "src/overlays/sessions-overlay.ts#SessionsOverlay.handleInput",
    "src/overlays/sessions-overlay.ts#SessionsOverlay.appendQueryText",
    "src/overlays/sessions-overlay.ts#SessionsOverlay.backspaceQueryText",
    "src/overlays/sessions-overlay.ts#SessionsOverlay.dispose",
    "src/overlays/help-overlay.ts#HelpOverlay.handleInput",
    "src/overlays/help-overlay.ts#HelpOverlay.appendQueryText",
    "src/overlays/help-overlay.ts#HelpOverlay.backspaceQueryText",
    "src/overlays/help-overlay.ts#HelpOverlay.dispose",
    "src/dashboards/agents-dashboard.ts#AgentsDashboard.handleInput",
    "src/dashboards/agents-dashboard.ts#AgentsDashboard.isTextInputActive",
    "src/dashboards/agents-dashboard.ts#AgentsDashboard.appendSteerText",
    "src/dashboards/agents-dashboard.ts#AgentsDashboard.backspaceSteerText",
    "src/dashboards/agents-dashboard.ts#AgentsDashboard.dispose",
    "src/overlays/theme-picker.ts#ThemePickerOverlay.handleInput",
    "src/overlays/theme-picker.ts#ThemePickerOverlay.dispose",
    "src/dashboards/workflow-dashboard.ts#WorkflowDashboard.handleInput",
    "src/dashboards/workflow-dashboard.ts#WorkflowDashboard.dispose",
    "src/dashboards/sim-inspector.ts#SimInspectorDashboard.handleInput",
    "src/dashboards/sim-inspector.ts#SimInspectorDashboard.dispose",
    "src/dashboards/context-inspector.ts#ContextInspectorDashboard.handleInput",
    "src/dashboards/context-inspector.ts#ContextInspectorDashboard.dispose",
    "src/components/editor-bar.ts#EditorBar.handleInput",
    "src/components/editor-bar.ts#EditorBar.hasAutocompleteOpen",
    "src/components/editor-bar.ts#EditorBar.closeAutocomplete",
    "src/components/editor-bar.ts#EditorBar.forwardWrappedEditorPaste",
    "src/components/editor-bar.ts#EditorBar.requestEditorRender",
    "src/components/editor-bar.ts#EditorBar.flushPendingInput",
    "src/components/editor-bar.ts#EditorBar.dispose",
  ],
  histories: {
    arbitrary: menuHistoryArb,
    runs: 80,
    fixedSeeds: [20261209, 20261210],
    bases: 2,
    states: [
      "split-marker-paste",
      "start-1-5-split-paste",
      "control-trap-in-paste",
      "plain-paste-with-controls",
      "empty-chunk-noop",
      "c1-control-rejected",
      "stale-prefix-recovery",
      "custom-provider-api-key-paste",
      "non-text-mode-paste-ignored",
      "skills-preview-active",
      "oversized-paste-inserted",
      "unicode-paste-and-typing",
      "normal-navigation-and-save",
    ],
    constructed: [
      {
        name: "agents-steer-paste-and-escape",
        enters: ["normal-navigation-and-save"],
        build: (generated) => appendStepsPreservingBase(generated, "agents", "text", [
          makeConstructedStep({ kind: "bracketed-paste" }),
          makeConstructedStep({ kind: "nav-escape" }),
        ]),
      },
      {
        name: "skills-preview-paste-and-escape",
        enters: ["skills-preview-active", "non-text-mode-paste-ignored", "normal-navigation-and-save"],
        build: (generated) => appendStepsPreservingBase(generated, "skills", "non-text", [
          makeConstructedStep({ kind: "type-char", ch: "p" }),
          makeConstructedStep({ kind: "bracketed-paste" }),
          makeConstructedStep({ kind: "nav-escape" }),
          makeConstructedStep({ kind: "type-char", ch: " " }),
        ], { nonTextVariant: "list" }),
      },
      {
        name: "checkpoint-nonempty-edit-backspace",
        enters: ["normal-navigation-and-save"],
        build: (generated) => appendStepsPreservingBase(generated, "checkpoint", "text", [
          makeConstructedStep({ kind: "type-char", ch: "a" }),
          makeConstructedStep({ kind: "backspace" }),
        ]),
      },
      {
        name: "command-palette-real-tab-and-active-base",
        enters: ["normal-navigation-and-save"],
        build: generated => appendStepsPreservingBase(generated, "command-palette", "text", [
          makeConstructedStep({ kind: "bracketed-paste", payload: "/reasoning" }),
          makeConstructedStep({ kind: "nav-tab" }),
          makeConstructedStep({ kind: "bracketed-paste", payload: "high" }),
          makeConstructedStep({ kind: "backspace" }),
        ]),
      },
      {
        name: "command-palette-nonempty-query-backspace",
        enters: ["normal-navigation-and-save"],
        build: (generated) => appendStepsPreservingBase(generated, "command-palette", "text", [
          makeConstructedStep({ kind: "type-char", ch: "a" }),
          makeConstructedStep({ kind: "backspace" }),
        ]),
      },
      {
        name: "custom-provider-api-key-1-5-split-paste",
        enters: ["start-1-5-split-paste", "split-marker-paste", "custom-provider-api-key-paste", "control-trap-in-paste"],
        build: (generated) =>
          appendCustomProviderApiKeySteps(generated, [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "dummy-key-123\r\n\x1b[A\x03",
              splitMode: "start-1-5",
            }),
            makeConstructedStep({ kind: "save-ctrl-s" }),
          ]),
      },
      {
        name: "custom-provider-api-key-3-3-neighbor",
        enters: ["split-marker-paste", "custom-provider-api-key-paste", "normal-navigation-and-save"],
        build: (generated) =>
          appendCustomProviderApiKeySteps(generated, [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "dummy-neighbor-33",
              splitMode: "start-3-3",
            }),
            makeConstructedStep({ kind: "save-ctrl-s" }),
          ]),
      },
      {
        name: "plain-paste-with-newlines-and-tabs",
        enters: ["plain-paste-with-controls", "unicode-paste-and-typing"],
        build: (generated) =>
          appendCustomProviderApiKeySteps(generated, [
            makeConstructedStep({
              kind: "plain-paste",
              text: "dummy-key-123\n",
            }),
            makeConstructedStep({
              kind: "plain-paste",
              text: "é\t🚀\r\n",
            }),
          ]),
      },
      {
        name: "empty-chunk-and-c1-preserve-selection",
        enters: ["empty-chunk-noop", "c1-control-rejected", "normal-navigation-and-save"],
        build: (generated) => {
          const component =
            SELECTION_TRACKING_MENUS.includes(generated.component) &&
            generated.component !== "sessions"
              ? generated.component
              : "command-palette";
          return appendStepsPreservingBase(generated, component, "text", [
            makeConstructedStep({ kind: "nav-down" }),
            makeConstructedStep({ kind: "empty-chunk" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x9bA" }),
          ]);
        },
      },
      {
        name: "stale-prefix-followed-by-key-and-esc",
        enters: ["stale-prefix-recovery", "normal-navigation-and-save"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "command-palette", "text", [
            makeConstructedStep({
              kind: "stale-prefix-then-key",
              stalePrefix: "\x1b[2",
              staleFollowKey: "a",
            }),
            makeConstructedStep({
              kind: "stale-prefix-then-key",
              stalePrefix: "\x1b[20",
              staleFollowKey: "\x1b",
              staleImmediateAbort: true,
            }),
          ]),
      },
      {
        name: "editor-bar-2-4-split-paste",
        enters: ["split-marker-paste"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "editor-bar", "text", [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "hello\nworld",
              splitMode: "start-2-4",
            }),
          ]),
      },
      {
        name: "non-text-theme-picker-ignores-split-paste",
        enters: ["non-text-mode-paste-ignored", "split-marker-paste", "control-trap-in-paste"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "theme-picker", "non-text", [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "\r\n\x1b[B",
              splitMode: "start-1-5",
            }),
          ]),
      },
      {
        name: "non-text-sim-inspector-ignores-split-paste",
        enters: ["non-text-mode-paste-ignored", "split-marker-paste"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "sim-inspector", "non-text", [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "urp",
              splitMode: "both-markers-and-payload",
            }),
            makeConstructedStep({ kind: "type-char", ch: "u" }),
          ]),
      },
      {
        name: "non-text-workflow-dashboard-ignores-split-paste",
        enters: ["non-text-mode-paste-ignored", "split-marker-paste", "normal-navigation-and-save"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "workflow-dashboard", "non-text", [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "\rk",
              splitMode: "both-markers-and-payload",
            }),
            makeConstructedStep({ kind: "nav-down" }),
          ]),
      },
      {
        name: "non-text-context-inspector-ignores-split-paste",
        enters: ["non-text-mode-paste-ignored", "split-marker-paste", "normal-navigation-and-save"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "context-inspector", "non-text", [
            makeConstructedStep({
              kind: "bracketed-paste",
              payload: "r",
              splitMode: "both-markers-and-payload",
            }),
            makeConstructedStep({ kind: "type-char", ch: "r" }),
            makeConstructedStep({ kind: "nav-down" }),
          ]),
      },
      {
        name: "oversized-bracketed-paste-complete-insertion",
        enters: ["oversized-paste-inserted", "split-marker-paste"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "command-palette", "text", [
            makeConstructedStep({
              kind: "oversized-paste",
              splitMode: "end-4-2",
            }),
          ]),
      },
      {
        name: "kitty-same-char-and-split-c1-csi-recovery",
        enters: ["c1-control-rejected", "unicode-paste-and-typing"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "command-palette", "text", [
            makeConstructedStep({ kind: "kitty-char", kittyCodePoint: 97, kittyShift: false }),
            makeConstructedStep({ kind: "type-char", ch: "a" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x9b| |@" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x9b|?|~" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x9b|2|TIMEOUT" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x9b2|\x80" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x9b2|é" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x1b[2|\x9bA" }),
            makeConstructedStep({ kind: "c1-control", c1Seq: "\x1b[200~|ok|\x1b[201~\x9bA" }),
          ]),
      },
      {
        name: "single-line-empty-paste-and-flush",
        enters: ["split-marker-paste", "normal-navigation-and-save"],
        build: (generated) =>
          appendStepsPreservingBase(generated, "command-palette", "text", [
            makeConstructedStep({ kind: "empty-sanitized-paste", splitMode: "start-3-3" }),
            makeConstructedStep({
              kind: "nav-escape",
              flushAfter: true,
              skipClockSettle: true,
            }),
          ]),
      },
      {
        name: "editor-bar-autocomplete-paste-and-esc",
        enters: ["split-marker-paste", "normal-navigation-and-save"],
        build: (generated) =>
          appendStepsPreservingBase(
            generated,
            "editor-bar",
            "text",
            [
              makeConstructedStep({ kind: "type-char", ch: " " }),
              makeConstructedStep({ kind: "type-char", ch: "/" }),
              makeConstructedStep({ kind: "type-char", ch: "a" }),
              makeConstructedStep({ kind: "type-char", ch: " " }),
              makeConstructedStep({ kind: "type-char", ch: "/" }),
              makeConstructedStep({ kind: "nav-escape" }),
              makeConstructedStep({ kind: "type-char", ch: " " }),
              makeConstructedStep({ kind: "type-char", ch: "/" }),
              makeConstructedStep({ kind: "empty-sanitized-paste", splitMode: "start-2-4" }),
            ],
            { withAutocomplete: true },
          ),
      },
      {
        name: "editor-bar-empty-paste-and-flush",
        enters: ["split-marker-paste", "c1-control-rejected", "normal-navigation-and-save"],
        build: (generated) =>
          appendStepsPreservingBase(
            generated,
            "editor-bar",
            "text",
            [
              makeConstructedStep({ kind: "empty-sanitized-paste", splitMode: "end-2-4" }),
              makeConstructedStep({ kind: "c1-control", c1Seq: "\x9bA" }),
              makeConstructedStep({ kind: "type-char", ch: " " }),
              makeConstructedStep({ kind: "type-char", ch: "/" }),
              makeConstructedStep({
                kind: "nav-escape",
                flushAfter: true,
                skipClockSettle: true,
              }),
            ],
            { withAutocomplete: true },
          ),
      },
    ],
  },
  resolve: resolveMenuPlan,
  model: modelMenuSequence,
  reached: (plan, trace) => {
    const reached = new Set<string>();
    const snapshot = (checkpoint: string) => trace.find(o => o.checkpoint === checkpoint)?.value as MenuStepObservation | undefined;
    const effects = (s: MenuStepObservation) => JSON.stringify([
      s.modeLabel, s.closed, s.saveCount, s.submittedCount, s.undoCount,
      s.selectedThemeCount, s.refreshVersion, s.checkpointOpenedCount,
      s.extraMutationCount, s.lastSavedSlug, s.lastSavedApiKey, s.lastSavedContent,
    ]);
    const semantic = (s: MenuStepObservation) => JSON.stringify([
      effects(s), s.visibleFieldText, s.maskedSecret, s.selectedRowIndex, s.autocompleteOpen,
    ]);
    for (const [i, step] of plan.steps.entries()) {
      const before = snapshot(`before-step-${i}`);
      const after = snapshot(`step-${i}`);
      if (!before || !after || before.closed || before.error || after.error) continue;
      const unchanged = semantic(before) === semantic(after);
      const nonText = ["list", "decision", "preview", "theme-picker", "workflow-dashboard", "sim-inspector", "context-inspector", "form:protocol", "create:save"].includes(before.modeLabel);
      const framed = ["bracketed-paste", "oversized-paste", "empty-sanitized-paste"].includes(step.kind);
      if (framed && effects(before) === effects(after)) {
        const bytes = step.chunks.join("");
        let offset = 0;
        const boundaries = step.chunks.slice(0, -1).map(chunk => offset += chunk.length);
        if (boundaries.some(cut => cut > 0 && (cut < 6 || cut > bytes.length - 6 && cut < bytes.length))) reached.add("split-marker-paste");
        if (step.chunks[0] === "\x1b") reached.add("start-1-5-split-paste");
        if (/[\r\n\t\x1b\x03\x13\x10\x7f\x80-\x9f]/.test(step.logicalText)) reached.add("control-trap-in-paste");
        if (nonText && unchanged) reached.add("non-text-mode-paste-ignored");
        if (before.modeLabel === "form:apiKey" && after.maskedSecret && after.maskedSecret.length > (before.maskedSecret?.length ?? 0)) reached.add("custom-provider-api-key-paste");
        if (step.kind === "oversized-paste" && after.visibleFieldText.length > 65536) reached.add("oversized-paste-inserted");
      }
      if (step.kind === "plain-paste" && /[\r\n\t]/.test(step.logicalText) && after.visibleFieldText !== before.visibleFieldText) reached.add("plain-paste-with-controls");
      if (/[^\x00-\x7f]/.test(step.logicalText) && after.visibleFieldText !== before.visibleFieldText) reached.add("unicode-paste-and-typing");
      if (step.kind === "empty-chunk" && unchanged) reached.add("empty-chunk-noop");
      if (step.kind === "c1-control" && !step.logicalText && unchanged) reached.add("c1-control-rejected");
      if (step.kind === "stale-prefix-then-key" && !unchanged) reached.add("stale-prefix-recovery");
      if (after.modeLabel === "preview") reached.add("skills-preview-active");
      if (!framed && (effects(before) !== effects(after) || before.selectedRowIndex !== after.selectedRowIndex || ["backspace", "nav-down", "nav-tab", "save-ctrl-s", "nav-escape"].includes(step.kind) && (!unchanged || before.renderedText !== after.renderedText))) reached.add("normal-navigation-and-save");
    }
    return [...reached];
  },
  driver: async (plan, observe) => {
    await runMenuDriver(plan, observe);
    for (const variant of ["whole", "singletons"] as const) {
      const steps = plan.steps.map(step => {
        if (!["bracketed-paste", "empty-sanitized-paste", "oversized-paste", "mixed-key-and-paste"].includes(step.kind)) return step;
        const bytes = step.chunks.join("");
        return { ...step, chunks: variant === "whole" ? [bytes] : bytes.split(""), chunkSettleMs: undefined };
      });
      await runMenuDriver({ ...plan, steps }, (checkpoint, value) => observe(`${variant}-${checkpoint}`, value));
    }
  },
  check: (plan, observations, expected) => {
    const finalObs = observations.find((o) => o.checkpoint === "final")?.value as
      | MenuStepObservation
      | undefined;
    if (!finalObs) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
        difference: "missing final observation",
      };
    }
    if (finalObs.error !== undefined) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
        difference: `unexpected error: ${finalObs.error}`,
      };
    }

    for (let i = 0; i < expected.steps.length; i++) {
      const stepExpected = expected.steps[i]!;
      const stepObs = observations.find((o) => o.checkpoint === `step-${i}`)?.value as
        | MenuStepObservation
        | undefined;
      if (!stepObs) {
        return {
          kind: "violation",
          checkpoint: `step-${i}`,
          law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
          difference: `missing observation step-${i}`,
        };
      }
      const diffs: string[] = [];
      if (stepObs.modeLabel !== stepExpected.modeLabel) {
        diffs.push(`modeLabel=${stepObs.modeLabel} expected=${stepExpected.modeLabel}`);
      }
      if (stepObs.closed !== stepExpected.closed) {
        diffs.push(`closed=${String(stepObs.closed)} expected=${String(stepExpected.closed)}`);
      }
      if (stepExpected.maskedSecretLength !== undefined) {
        const expectedBullets = "•".repeat(stepExpected.maskedSecretLength);
        if (stepObs.maskedSecret !== expectedBullets) {
          diffs.push(
            `maskedSecretLength=${stepObs.maskedSecret?.length ?? -1} expected=${stepExpected.maskedSecretLength}`,
          );
        }
        if (stepObs.visibleFieldText !== expectedBullets) {
          diffs.push(
            `visibleSecretBullets=${JSON.stringify(stepObs.visibleFieldText)} expected=${JSON.stringify(expectedBullets)}`,
          );
        }
        if (
          stepExpected.secretValue !== undefined &&
          stepExpected.secretValue.length >= 3 &&
          stepObs.renderedText.includes(stepExpected.secretValue)
        ) {
          diffs.push(`raw apiKey leaked in renderedText`);
        }
      } else if (stepExpected.paletteQueryEffect) {
        const before = observations.find(o => o.checkpoint === `before-step-${i}`)?.value as MenuStepObservation | undefined;
        if (!before) diffs.push("missing pre-input query/selection");
        else {
          const effect = stepExpected.paletteQueryEffect;
          let query = before.visibleFieldText;
          if (effect.kind === "append") query += effect.text;
          else if (effect.kind === "delete") query = Array.from(query).slice(0, -1).join("");
          if (effect.kind === "complete" && before.selectedCompletion) {
            const chosen = before.selectedCompletion;
            if (chosen.explicit ? stepObs.visibleFieldText !== chosen.value : stepObs.visibleFieldText.trim() !== chosen.value.trim()) diffs.push("Tab did not complete the displayed selection");
          } else if (stepObs.visibleFieldText !== query) diffs.push("visibleFieldText palette effect lost logical insertion/deletion");
          const previous = i === 0 ? "" : (observations.find(o => o.checkpoint === `step-${i - 1}`)?.value as MenuStepObservation | undefined)?.visibleFieldText;
          if (before.visibleFieldText !== previous) diffs.push("query changed between inputs");
        }
      } else if (stepObs.visibleFieldText !== stepExpected.text) {
        diffs.push(
          `visibleFieldTextLength=${stepObs.visibleFieldText.length} expectedLength=${stepExpected.text.length}; actual=${JSON.stringify(stepObs.visibleFieldText.slice(0, 80))} expected=${JSON.stringify(stepExpected.text.slice(0, 80))}`,
        );
      }
      if (stepObs.saveCount !== stepExpected.saveCount) {
        diffs.push(`saveCount=${stepObs.saveCount} expected=${stepExpected.saveCount}`);
      }
      if (stepObs.lastSavedSlug !== stepExpected.lastSavedSlug) {
        diffs.push(
          `lastSavedSlug=${String(stepObs.lastSavedSlug)} expected=${String(stepExpected.lastSavedSlug)}`,
        );
      }
      if (stepObs.lastSavedApiKey !== stepExpected.lastSavedApiKey) {
        diffs.push(
          `lastSavedApiKey mismatch expectedLength=${stepExpected.lastSavedApiKey?.length ?? 0}`,
        );
      }
      if (stepObs.lastSavedContent !== stepExpected.lastSavedContent) {
        diffs.push(
          `lastSavedContent=${String(stepObs.lastSavedContent)} expected=${String(stepExpected.lastSavedContent)}`,
        );
      }
      if (stepObs.submittedCount !== stepExpected.submittedCount) {
        diffs.push(`submittedCount=${stepObs.submittedCount} expected=${stepExpected.submittedCount}`);
      }
      if (stepObs.undoCount !== stepExpected.undoCount) {
        diffs.push(`undoCount=${stepObs.undoCount} expected=${stepExpected.undoCount}`);
      }
      if (stepObs.selectedThemeCount !== stepExpected.selectedThemeCount) {
        diffs.push(
          `selectedThemeCount=${stepObs.selectedThemeCount} expected=${stepExpected.selectedThemeCount}`,
        );
      }
      if (stepObs.refreshVersion !== stepExpected.refreshVersion) {
        diffs.push(`refreshVersion=${stepObs.refreshVersion} expected=${stepExpected.refreshVersion}`);
      }
      if (stepObs.checkpointOpenedCount !== stepExpected.checkpointOpenedCount) {
        diffs.push(
          `checkpointOpenedCount=${stepObs.checkpointOpenedCount} expected=${stepExpected.checkpointOpenedCount}`,
        );
      }
      if (stepObs.extraMutationCount !== stepExpected.extraMutationCount) {
        diffs.push(
          `extraMutationCount=${stepObs.extraMutationCount} expected=${stepExpected.extraMutationCount}`,
        );
      }
      // Verify no-op empty-chunk and c1-control never reset an existing non-zero selection.
      if (
        stepExpected.selectedIndexPreserved &&
        (stepObs.kind === "empty-chunk" || stepObs.kind === "c1-control") &&
        i > 0 &&
        SELECTION_TRACKING_MENUS.includes(plan.component)
      ) {
        const prevObs = observations.find((o) => o.checkpoint === `step-${i - 1}`)?.value as
          | MenuStepObservation
          | undefined;
        if (prevObs && stepObs.selectedRowIndex !== prevObs.selectedRowIndex) {
          diffs.push(
            `selectionReset=${stepObs.selectedRowIndex} expected=${prevObs.selectedRowIndex}`,
          );
        }
      }
      if (
        plan.component === "workflow-dashboard" &&
        stepObs.selectedRowIndex !== stepExpected.selectedIndex
      ) {
        diffs.push(
          `selectedRowIndex=${stepObs.selectedRowIndex} expected=${stepExpected.selectedIndex}`,
        );
      }

      if (
        plan.component === "editor-bar" && plan.withAutocomplete &&
        stepObs.autocompleteOpen !== stepExpected.autocompleteOpen
      ) {
        diffs.push(`autocompleteOpen=${String(stepObs.autocompleteOpen)} expected=${String(stepExpected.autocompleteOpen)}`);
      }
      for (const variant of ["whole", "singletons"] as const) {
        const other = observations.find(o => o.checkpoint === `${variant}-step-${i}`)?.value as MenuStepObservation | undefined;
        const publicSnapshot = (value: MenuStepObservation) => {
          const { invalidateCount: _internalCount, ...visibleAndEffects } = value;
          return visibleAndEffects;
        };
        if (!other || JSON.stringify(publicSnapshot(other)) !== JSON.stringify(publicSnapshot(stepObs))) {
          diffs.push(`${variant} transport changed focused text, masking, visible rows/selection or command effects`);
        }
      }
      if (diffs.length > 0) {
        return {
          kind: "violation",
          checkpoint: `step-${i}`,
          law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
          difference: diffs.join("; "),
        };
      }
    }

    const postDisposeObs = observations.find((o) => o.checkpoint === "post-dispose")?.value as
      | MenuPostDisposeObservation
      | undefined;
    if (!postDisposeObs) {
      return {
        kind: "violation",
        checkpoint: "post-dispose",
        law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
        difference: "missing post-dispose observation",
      };
    }
    const postDisposeDiffs: string[] = [];
    if (postDisposeObs.closedAfterDisposeWait !== postDisposeObs.closedBeforeDispose) {
      postDisposeDiffs.push(
        `closedAfterDisposeWait=${String(postDisposeObs.closedAfterDisposeWait)} expected=${String(postDisposeObs.closedBeforeDispose)}`,
      );
    }
    if (
      postDisposeObs.visibleFieldTextAfterPostDisposeInputs !==
      postDisposeObs.visibleFieldTextBeforeDispose
    ) {
      postDisposeDiffs.push(
        `visibleFieldTextAfterDispose=${JSON.stringify(postDisposeObs.visibleFieldTextAfterPostDisposeInputs)} expected=${JSON.stringify(postDisposeObs.visibleFieldTextBeforeDispose)}`,
      );
    }
    if (postDisposeObs.saveCountAfterPostDisposeInputs !== postDisposeObs.saveCountBeforeDispose) {
      postDisposeDiffs.push(
        `saveCountAfterDispose=${postDisposeObs.saveCountAfterPostDisposeInputs} expected=${postDisposeObs.saveCountBeforeDispose}`,
      );
    }
    if (
      postDisposeObs.submittedCountAfterPostDisposeInputs !==
      postDisposeObs.submittedCountBeforeDispose
    ) {
      postDisposeDiffs.push(
        `submittedCountAfterDispose=${postDisposeObs.submittedCountAfterPostDisposeInputs} expected=${postDisposeObs.submittedCountBeforeDispose}`,
      );
    }
    if (
      postDisposeObs.selectedThemeCountAfterPostDisposeInputs !==
      postDisposeObs.selectedThemeCountBeforeDispose
    ) {
      postDisposeDiffs.push(
        `selectedThemeCountAfterDispose=${postDisposeObs.selectedThemeCountAfterPostDisposeInputs} expected=${postDisposeObs.selectedThemeCountBeforeDispose}`,
      );
    }
    if (
      postDisposeObs.selectedRowIndexAfterPostDisposeInputs !==
      postDisposeObs.selectedRowIndexBeforeDispose
    ) {
      postDisposeDiffs.push(
        `selectedRowIndexAfterDispose=${postDisposeObs.selectedRowIndexAfterPostDisposeInputs} expected=${postDisposeObs.selectedRowIndexBeforeDispose}`,
      );
    }
    if (postDisposeObs.undoCountAfterPostDisposeInputs !== postDisposeObs.undoCountBeforeDispose) {
      postDisposeDiffs.push(
        `undoCountAfterDispose=${postDisposeObs.undoCountAfterPostDisposeInputs} expected=${postDisposeObs.undoCountBeforeDispose}`,
      );
    }
    if (
      postDisposeObs.refreshVersionAfterPostDisposeInputs !==
      postDisposeObs.refreshVersionBeforeDispose
    ) {
      postDisposeDiffs.push(
        `refreshVersionAfterDispose=${postDisposeObs.refreshVersionAfterPostDisposeInputs} expected=${postDisposeObs.refreshVersionBeforeDispose}`,
      );
    }
    if (
      postDisposeObs.checkpointOpenedCountAfterPostDisposeInputs !==
      postDisposeObs.checkpointOpenedCountBeforeDispose
    ) {
      postDisposeDiffs.push(
        `checkpointOpenedCountAfterDispose=${postDisposeObs.checkpointOpenedCountAfterPostDisposeInputs} expected=${postDisposeObs.checkpointOpenedCountBeforeDispose}`,
      );
    }
    if (
      postDisposeObs.extraMutationCountAfterPostDisposeInputs !==
      postDisposeObs.extraMutationCountBeforeDispose
    ) {
      postDisposeDiffs.push(
        `extraMutationCountAfterDispose=${postDisposeObs.extraMutationCountAfterPostDisposeInputs} expected=${postDisposeObs.extraMutationCountBeforeDispose}`,
      );
    }
    if (postDisposeDiffs.length > 0) {
      return {
        kind: "violation",
        checkpoint: "post-dispose",
        law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
        difference: postDisposeDiffs.join("; "),
      };
    }

    return { kind: "pass" };
  },
  calibrations: [
    {
      name: "tab-lost-selected-completion",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "Tab did not complete",
      history: { constructed: "command-palette-real-tab-and-active-base" },
      corrupt: trace => trace.map(o => o.checkpoint === "step-1" ? { ...o, value: { ...(o.value as MenuStepObservation), visibleFieldText: "not-the-selected-command" } } : o),
    },
    {
      name: "partition-changed-visible-rows",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "transport changed",
      history: { constructed: "command-palette-nonempty-query-backspace" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-step-0" ? {
        ...obs, value: { ...(obs.value as MenuStepObservation), renderedText: "missing rows" },
      } : obs),
    },
    {
      name: "raw-sim-normal-key-not-forwarded",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "undoCount",
      history: { constructed: "non-text-sim-inspector-ignores-split-paste" },
      corrupt: (trace) => trace.map((obs) => obs.checkpoint === "step-1" ? {
        ...obs, value: { ...(obs.value as MenuStepObservation), undoCount: 0 },
      } : obs),
    },
    {
      name: "raw-agents-steer-not-cancelled",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "modeLabel",
      history: { constructed: "agents-steer-paste-and-escape" },
      corrupt: (trace) => trace.map((obs) => obs.checkpoint === "step-1" ? {
        ...obs, value: { ...(obs.value as MenuStepObservation), modeLabel: "steer" },
      } : obs),
    },
    {
      name: "raw-skills-preview-not-dismissed",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "modeLabel",
      history: { constructed: "skills-preview-paste-and-escape" },
      corrupt: (trace) => trace.map((obs) => obs.checkpoint === "step-2" ? {
        ...obs, value: { ...(obs.value as MenuStepObservation), modeLabel: "preview" },
      } : obs),
    },
    {
      name: "raw-checkpoint-backspace-not-applied",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "visibleFieldText",
      history: { constructed: "checkpoint-nonempty-edit-backspace" },
      corrupt: (trace) => trace.map((obs) => obs.checkpoint === "step-1" ? {
        ...obs, value: { ...(obs.value as MenuStepObservation), visibleFieldText: "a" },
      } : obs),
    },
    {
      name: "raw-command-palette-backspace-not-applied",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "visibleFieldText",
      history: { constructed: "command-palette-nonempty-query-backspace" },
      corrupt: (trace) => trace.map((obs) => obs.checkpoint === "step-1" ? {
        ...obs, value: { ...(obs.value as MenuStepObservation), visibleFieldText: "a" },
      } : obs),
    },
    {
      name: "leaked-api-key-render",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "raw apiKey leaked in renderedText",
      history: { constructed: "custom-provider-api-key-1-5-split-paste" },
      corrupt: (trace, plan) => {
        const pasteIdx = 0;
        if (pasteIdx < 0 || plan.steps[pasteIdx]?.kind !== "bracketed-paste") return undefined;
        const finalObs = trace.find((o) => o.checkpoint === "final")?.value as
          | MenuStepObservation
          | undefined;
        const secret =
          finalObs?.lastSavedApiKey && finalObs.lastSavedApiKey.length >= 3
            ? finalObs.lastSavedApiKey
            : sanitizeIndependentSingleLine(plan.steps[pasteIdx]!.logicalText);
        return trace.map((obs) =>
          obs.checkpoint === `step-${pasteIdx}`
            ? {
                ...obs,
                value: {
                  ...(obs.value as MenuStepObservation),
                  renderedText: `${(obs.value as MenuStepObservation).renderedText}\nAPI Key: ${secret}`,
                },
              }
            : obs,
        );
      },
    },
    {
      name: "empty-chunk-reset-selection",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "selectionReset",
      history: { constructed: "empty-chunk-and-c1-preserve-selection" },
      corrupt: (trace, plan) => {
        const idx = 1;
        if (idx <= 0 || plan.steps[idx]?.kind !== "empty-chunk") return undefined;
        return trace.map((obs) =>
          obs.checkpoint === `step-${idx}`
            ? {
                ...obs,
                value: {
                  ...(obs.value as MenuStepObservation),
                  selectedRowIndex: 0,
                },
              }
            : obs,
        );
      },
    },
    {
      name: "non-text-sim-acted-on-paste",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "undoCount",
      history: { constructed: "non-text-sim-inspector-ignores-split-paste" },
      corrupt: (trace, plan) => {
        const lastIdx = 0;
        return trace.map((obs) =>
          obs.checkpoint === `step-${lastIdx}`
            ? {
                ...obs,
                value: {
                  ...(obs.value as MenuStepObservation),
                  undoCount: (obs.value as MenuStepObservation).undoCount + 1,
                },
              }
            : obs,
        );
      },
    },
    {
      name: "editor-leaked-split-marker",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "visibleFieldText",
      history: { constructed: "editor-bar-2-4-split-paste" },
      corrupt: (trace, plan) => {
        const lastIdx = 0;
        return trace.map((obs) =>
          obs.checkpoint === `step-${lastIdx}`
            ? {
                ...obs,
                value: {
                  ...(obs.value as MenuStepObservation),
                  visibleFieldText: `200~${(obs.value as MenuStepObservation).visibleFieldText}`,
                },
              }
            : obs,
        );
      },
    },
    {
      name: "post-dispose-leaked-timer-or-mutation",
      law: "menu-input-paste:text-and-nontext-components-chunk-invariance",
      difference: "closedAfterDisposeWait",
      history: { constructed: "non-text-theme-picker-ignores-split-paste" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "post-dispose"
            ? {
                ...obs,
                value: {
                  ...(obs.value as MenuPostDisposeObservation),
                  closedAfterDisposeWait: true,
                },
              }
            : obs,
        ),
    },
  ],
});
