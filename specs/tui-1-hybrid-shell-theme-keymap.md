# TUI-1: Hybrid Shell, Theme, Keymap, Slots & Status Footer

**Slug:** `tui-1-hybrid-shell-theme-keymap`  
**Master Spec Reference:** `specs/harsi-tui-SPEC.md` (Sections 1, 2, 3.1, 3.3, 4.1, 4.2, 4.3, 7)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Install and exact-pin `@earendil-works/pi-tui@1.8.0` in `packages/cli`, inspect its real TypeScript APIs, and implement the foundational TUI shell for `harsi`:
1. Thin adapter/notes around real `@earendil-works/pi-tui@1.8.0` (`packages/cli/src/tui-adapter.ts` + `packages/cli/src/PI-TUI-API-NOTES.md`).
2. Hybrid Main Screen (`TuiMainScreen` / scrollback-preserving primary screen) + Alternate Screen (`AltScreen`) switcher and state reducer (`packages/cli/src/app.ts`), wrapping differential frame output in **CSI 2026 Synchronized Output** (`\x1b[?2026h` ... `\x1b[?2026l`).
3. Two-tier hot-reloaded theme system (`packages/cli/src/theme/{defaults,loader}.ts`) loading `~/.pi/harness/tui/theme.json`, validating against JSON schema, resolving semantic roles from color vars, with built-in dark & light defaults and `200 ms` debounced hot-reload on save.
4. Customizable keybindings loader & conflict detector (`packages/cli/src/keymap/{defaults,loader}.ts`) loading `~/.pi/harness/tui/keybindings.json` with `matchesKey()` routing for all Section 4.2 actions.
5. Extension UI Slot Registry (`packages/cli/src/slots/registry.ts`): `registerFooterSegment`, `registerHeaderPill`, `registerToolRenderer`, `registerSlashCommand`.
6. Composable Status Footer & Live Diagnostics Strip (`packages/cli/src/components/status-footer.ts`) rendering model + `[small|frontier]`, `harness@shortSha (+N notes)`, sandbox badge (red warning on `"disabled"`), `RSI PAUSED` badge, pending checkpoint badge (`Ctrl+A`), context tokens/cost, custom segments sorted by priority, and non-blocking save-time diagnostics above the footer.

## Scope

1. **Dependency Pin & API Inspection**
   - Exact-pin `"@earendil-works/pi-tui": "1.8.0"` in `packages/cli/package.json` and run `npm install`.
   - Document verified `@earendil-works/pi-tui@1.8.0` exports in `packages/cli/src/PI-TUI-API-NOTES.md` and expose clean helpers in `packages/cli/src/tui-adapter.ts` (including CSI 2026 synchronized output framing and headless/virtual terminal testing support).

2. **Theme System (`packages/cli/src/theme/`)**
   - `defaults.ts`: Built-in `harsi-midnight` (dark) and `harsi-daylight` (light) palettes matching Section 4.1 (`vars` + `roles`), plus exported theme JSON schema object.
   - `loader.ts`: `loadTheme(piHome)` / `createThemeWatcher(piHome, onReload)` — validates `theme.json`, resolves role -> var -> hex/ANSI styling, falls back cleanly to default theme while reporting non-blocking diagnostic on invalid JSON/schema/missing var reference, and hot-reloads within `200 ms` on file save without restarting the TUI.

3. **Keymap System (`packages/cli/src/keymap/`)**
   - `defaults.ts`: Default keymap table covering all Section 4.2 actions (`palette.open` = `ctrl+k`, `checkpoint.open` = `ctrl+a`, `repl.togglePython` = `e`, `repl.toggleDiff` = `d`, `repl.toggleSpillover` = `o`, `overlay.dismiss` = `escape`, `autocomplete.accept` = `tab`, `agent.steer` = `s`, `agent.stop` = `x`, `agent.retry` = `r`).
   - `loader.ts`: `loadKeymap(piHome)` / `detectKeymapConflicts(bindings)` / `matchesKey(input, binding)` / `resolveAction(input, scope, keymap)` — loads `~/.pi/harness/tui/keybindings.json`, merges user overrides, flags same-scope conflicts as non-blocking diagnostics, and routes key sequences cleanly.

4. **Extension Slot Registry (`packages/cli/src/slots/registry.ts`)**
   - `TuiSlotRegistry` implementing Section 4.3:
     - `registerFooterSegment(id, priority, renderFn)`
     - `registerHeaderPill(id, priority, renderFn)`
     - `registerToolRenderer(namespaceFn, renderFn)`
     - `registerSlashCommand({ name, description, argsHint, completeArgs?, run })`
   - Deterministic ordering by `(priority, id)` and clean unregister/dispose handles.

5. **Status Footer & Diagnostics (`packages/cli/src/components/status-footer.ts`)**
   - Renders header pills (`[role: <role>]`, `[sandbox: enforced|NO-SANDBOX]`, plus registered custom header pills).
   - Renders footer bar combining built-in segments (`model + [small|frontier]`, `harness@shortSha (+N notes)`, sandbox warning badge when `sandboxMode === "disabled"`, `RSI PAUSED` when `rsiPaused`, pending checkpoint `Ctrl+A` badge when checkpoints wait, `contextTokens` + `$usageUsd`) and any custom segments registered via `TuiSlotRegistry`.
   - Renders non-blocking diagnostic strip above the footer whenever `status.diagnostics`, theme load errors, or keymap conflict diagnostics are present.

6. **Hybrid Shell Controller (`packages/cli/src/app.ts`)**
   - `HarsiTuiApp` consuming `HarsiHostClient` (`watchConversation`, `watchTaskGraph`, `watchStatus`), `TuiSlotRegistry`, `ThemeManager`, and `KeymapManager`.
   - Manages screen mode (`"main"` using native terminal scrollback vs `"alt"` for dashboards with `\x1b[?1049h` / `\x1b[?1049l` enter/leave and `Esc` return to Main Chat).
   - Wraps every rendered frame in CSI 2026 Synchronized Output (`\x1b[?2026h` ... `\x1b[?2026l`) using differential updates.
   - Clean lifecycle (`start()`, `renderFrame()`, `handleKey(data)`, `enterAltScreen(viewId)`, `exitAltScreen()`, `stop()`).

## Acceptance Criteria

1. `@earendil-works/pi-tui` is exact-pinned to `"1.8.0"` in `packages/cli/package.json`, installed cleanly in `package-lock.json`, and its real `.d.ts` exports are documented in `packages/cli/src/PI-TUI-API-NOTES.md` and wrapped in `packages/cli/src/tui-adapter.ts`.
2. `packages/cli/src/app.ts` implements `HarsiTuiApp` with hybrid Main Screen / Alternate Screen switching (`Esc` returns cleanly from AltScreen to Main Chat) and differential frame rendering wrapped in CSI 2026 Synchronized Output (`\x1b[?2026h` ... `\x1b[?2026l`), verified by a **CSI 2026 frame snapshot test**.
3. `packages/cli/src/theme/` implements built-in dark (`harsi-midnight`) and light (`harsi-daylight`) two-tier themes, schema validation with non-blocking diagnostics on invalid `theme.json`, and debounced (`200 ms`) live hot-reload — verified by a **live `theme.json` save test** proving updated ANSI colors appear in the next rendered frame without restarting `HarsiTuiApp`.
4. `packages/cli/src/keymap/` implements all Section 4.2 default keybindings, user overrides from `keybindings.json`, same-scope conflict detection, and `matchesKey()` / `resolveAction()` routing across scopes (`global`, `replCard`, `overlay`, `editor`, `dashboard`).
5. `packages/cli/src/slots/registry.ts` implements `registerFooterSegment`, `registerHeaderPill`, `registerToolRenderer`, and `registerSlashCommand` with deterministic priority ordering, verified by a **custom footer widget & header pill registration test** rendering live inside `HarsiTuiApp`.
6. `packages/cli/src/components/status-footer.ts` renders all required default footer segments (`model + [small|frontier]`, `harness@shortSha (+N notes)`, sandbox warning badge when `disabled`, `RSI PAUSED`, pending checkpoint badge, context tokens + `$cost`) plus the non-blocking diagnostic strip above the footer on live diagnostics.
7. All direct `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports remain strictly inside `packages/core/src/adapters/` (verified by `adapter-isolation.test.ts`), zero `as any` / `@ts-ignore` / `@ts-expect-error` across the repo, and `npm run build && npm run typecheck && npm test` passes with zero errors across all 9 workspace packages.
