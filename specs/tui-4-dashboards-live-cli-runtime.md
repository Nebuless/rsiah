# TUI-4: Focused Dashboards, Live Interactive CLI Runtime & End-to-End Integration

**Slug:** `tui-4-dashboards-live-cli-runtime`  
**Master Spec Reference:** `specs/harsi-tui-SPEC.md` (Sections 2, 3.1, 3.2, 4, 6.3, 7) + `specs/harsi-agent-SPEC.md` (Sections 2, 10)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Complete the `harsi` TUI with all 4 focused full-screen dashboards AND wire the full live interactive `harsi` CLI entry point so running `harsi` in a real terminal boots the complete backend runtime + `HarsiTuiApp` end-to-end:

1. **Workflow & Task Graph Dashboard** (`packages/cli/src/dashboards/workflow-dashboard.ts`): `Ctrl+W` / `/workflow` view consuming `host.watchTaskGraph()`, rendering active/completed workflows, step-by-step DAG/tree status (`pending | running | waiting_checkpoint | completed | failed | stopped`), ASCII Gantt/timing bars, cost/duration summary, and jumping directly to `CheckpointModal` for waiting checkpoints.
2. **Subagent Monitor & Control Dashboard** (`packages/cli/src/dashboards/agents-dashboard.ts`): `Ctrl+A` / `/agents` / `/subagents` view consuming `host.watchTaskGraph()`, listing live subagents with role/model/status/timing, and supporting interactive **`s` (Steer)** (inline prompt -> `host.steerSubagent(id, msg)`), **`x` (Stop)** (`host.stopSubagent(id)`), and **`r` (Retry)** (`host.retrySubagent(id)`).
3. **Prompt & Cache Inspector Dashboard** (`packages/cli/src/dashboards/context-inspector.ts`): `/preview-context` view consuming `host.previewContext(convId)`, rendering the ordered 8 prompt sections with per-section token counts, percentage bars, static vs dynamic cache-boundary marker, and copy/scroll inspection.
4. **SIM & Harness Diff Inspector Dashboard** (`packages/cli/src/dashboards/sim-inspector.ts`): `/sim` & `/harness diff` view consuming `host.listSimRecords(rootCauseId?)`, `host.getHarnessDiff()`, `host.undoLastHarnessEdit(logToSim)`, and `host.setRsiPaused(bool)`, displaying SIM records grouped by `rootCauseId` (outcome badges: `promoted`, `rejected`, `reverted`, `canary_warning`), unified harness diff (`diffAdd`/`diffDel`), quick `u` undo last harness edit, and `p` pause/resume RSI toggle.
5. **Dashboard Wiring + Polish in `HarsiTuiApp`** (`packages/cli/src/app.ts` & `packages/cli/src/components/transcript.ts`):
   - Wire `Ctrl+W` -> `WorkflowDashboard`, `Ctrl+A` -> `AgentsDashboard`, and `CommandDispatcher` `openDashboard("workflow" | "agents" | "preview-context" | "sim")` directly to the 4 real dashboards (dismissing cleanly on `Esc` back to Main Chat).
   - Clean up legacy hint text in `packages/cli/src/components/transcript.ts:441` so it accurately reflects `Ctrl+P command palette  |  Ctrl+K checkpoints  |  Ctrl+W workflows  |  Ctrl+A agents`.
6. **Live Interactive Host Runtime & `harsi` CLI Boot** (`packages/cli/src/live-runtime.ts` & `packages/cli/src/main.ts`):
   - Implement `bootLiveHarsiHost(options)` following `harsi-agent-SPEC.md` Section 2 Host Startup Sequence:
     1. `bootstrapHarsiHome({ piHome })`
     2. Pin Tier-3 digests (`pinTier3Digests`)
     3. Open `FileCredentialStore` + `FileModelsStore` + `better-custom-bridge` (loading `~/.pi/harness/providers/better-custom/custom-providers.json` + `~/.pi/credentials/custom-providers-auth.json` into Pi `Models` so `custom.<slug>/<modelId>` works live!)
     4. Open SQLite storage (`~/.pi/sessions/<workspace-hash>.sqlite`), `NodeExecutionEnv(workspaceDir)`, and `Harness` with all extensions (`ExtendedCodingTools`, `SafetyGuardrails`, `ReplExtension`, `MemoryExtension`, `RolesResolver`, `WorkflowsEngine`, `ContinualRsi`)
     5. Bind/resume the root conversation with `modelTools: [replExecTool]` and requested `--model` / `--role`
     6. Return `{ hostClient, conversationId, dispose() }` using `createHarsiHostClient(...)`, ensuring `watchConversation` surfaces assistant text, tool call summaries, and live streaming/error feedback cleanly to `HarsiTuiApp`.
   - Update `packages/cli/src/main.ts` so:
     - `harsi` (with no subcommand, or with flags `--model <id>`, `--role <name>`, `--pi-home <dir>`, `--workspace <dir>`, `--no-sandbox`, `--prompt <text>`) launches the live interactive `HarsiTuiApp` on `ProcessTerminal` (or runs a non-interactive `--prompt` turn cleanly if `--print` is passed), with clean SIGINT/SIGTERM/exit teardown!
     - `harsi doctor` and `harsi replay` continue to work identically.

## Acceptance Criteria

1. `WorkflowDashboard` (`Ctrl+W` / `/workflow`) renders live task graph nodes, status badges, ASCII Gantt timing bars, and transitions to `CheckpointModal` on a waiting checkpoint; `AgentsDashboard` (`Ctrl+A` / `/agents`) lists subagents and invokes `host.steerSubagent`, `host.stopSubagent`, and `host.retrySubagent` interactively, verified by unit + `HarsiTuiApp` virtual-terminal tests.
2. `ContextInspectorDashboard` (`/preview-context`) renders all ordered prompt sections, token counts, and the cache-boundary marker from `host.previewContext(convId)`; `SimInspectorDashboard` (`/sim` & `/harness diff`) renders SIM records grouped by `rootCauseId`, colorized harness diff (`diffAdd`/`diffDel`), undo (`u`), and RSI pause/resume (`p`), verified by unit + `HarsiTuiApp` virtual-terminal tests.
3. All 4 dashboards are wired into `HarsiTuiApp` (`Ctrl+W`, `Ctrl+A`, `Esc`, and `CommandDispatcher.openDashboard(...)`), exported from `packages/cli/src/index.ts`, and `transcript.ts:441` hint text matches the real keybindings (`Ctrl+P`, `Ctrl+K`, `Ctrl+W`, `Ctrl+A`).
4. `bootLiveHarsiHost()` in `packages/cli/src/live-runtime.ts` boots the real backend stack (bootstrap, Tier-3 pin, `FileModelsStore` + `better-custom-bridge`, SQLite `Harness`, all extensions including `ReplExtension`, `MemoryExtension`, `RolesResolver`, `WorkflowsEngine`, `ContinualRsi`, `createHarsiHostClient`), AND is verified by a **live integration test** using a local mock OpenAI-compatible HTTP server (`custom.test-live/mock-model`) + real `bootLiveHarsiHost()` + `HarsiTuiApp` on `VirtualTerminal` completing an actual prompt -> `repl_exec` tool call -> response round-trip cleanly!
5. `packages/cli/src/main.ts` supports interactive `harsi [--model <id>] [--role <name>] [--pi-home <dir>] [--workspace <dir>] [--no-sandbox]` alongside `harsi doctor`, `harsi replay`, and `harsi --help`, with clean argument parsing tests and zero regressions on existing CLI tests.
6. Zero direct `@earendil-works/pi-durable` or `@earendil-works/pi-ai` imports outside `packages/core/src/adapters/`; zero direct `@earendil-works/pi-tui` imports outside `packages/cli/src/tui-adapter.ts`; zero `as any` / `@ts-ignore` / `@ts-expect-error`; `npm run build && npm run typecheck && npm test` passes with zero errors across all 9 packages.
