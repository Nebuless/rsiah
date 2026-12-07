# TUI-3: Core Overlays, Modals & Management Drawers

**Slug:** `tui-3-overlays-and-drawers`  
**Master Spec Reference:** `specs/harsi-tui-SPEC.md` (Sections 2, 3.1, 3.2, 4, 7)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Implement all interactive overlays, modals, and management drawers in `packages/cli`, wired cleanly into `HarsiTuiApp` via `HarsiHostClient`:
1. **Unified Fuzzy Command Palette** (`packages/cli/src/overlays/command-palette.ts`): `Ctrl+P` fuzzy overlay searching commands, workflows, skills, roles, models, and custom slot commands, executing on `Enter` and dismissing on `Esc`.
2. **Model Switcher Overlay** (`packages/cli/src/overlays/model-switcher.ts`): `Ctrl+M` / `/model` overlay displaying built-in OAuth/API-key models and `custom.<slug>` models grouped with alias badges (`fast`, `coder`, `reviewer`, `oracle`, `optimizer`, `local-small`), `ModelProfile` badge (`frontier` vs `small`), context window/cost summary, and immediate `host.switchModel(id)`.
3. **Role Switcher Overlay** (`packages/cli/src/overlays/role-switcher.ts`): `Ctrl+R` / `/role` overlay listing global, project, and built-in roles with effective tool/skill ceiling preview (e.g. `read-only` badge for `scout`) and immediate `host.switchRole(name)`.
4. **Human Checkpoint & Tier-2 Approval Modal** (`packages/cli/src/overlays/checkpoint-modal.ts`): `Ctrl+K` modal rendering pending `CheckpointPendingInfo` (including `rsiOptimize` Tier-2 scorecard diffs + composite $\Delta S$ / gate summary when present) with `[A]pprove`, `[E]dit` (inline edited payload prompt), `[R]eject`, and `[D]efer`, invoking `host.resolveCheckpoint(runId, stepKey, decision)` and emitting an immediate footer badge count while pending.
5. **Custom Provider Manager Drawer** (`packages/cli/src/drawers/custom-provider-drawer.ts`): `/custom-provider` interactive drawer over `host.manageCustomProviders(...)` supporting **list**, **add/edit** (slug, base URL, protocol `openai-completions | openai-responses | anthropic-messages | google-generative-ai`, auth mode, masked secret input that never echoes raw keys, `compat` toggles), **discover `/models`**, **test connection**, **sync `models.dev`**, and **delete**.
6. **Skills Manager Drawer** (`packages/cli/src/drawers/skills-drawer.ts`): `/skills` interactive drawer over `host.manageSkills(...)` supporting **list** with `[G]`/`[P]`/`[S]` scope badges, **preview `SKILL.md`**, **enable/disable toggle**, **insert `/skill:<slug>` into editor**, **create new skill**, and **delete**.
7. **Overlay Stack & Drawer Lifecycle in `HarsiTuiApp`** (`packages/cli/src/app.ts`): single active overlay/drawer controller supporting keymap routing (`overlay` scope, `Esc` dismiss, `Ctrl+P`, `Ctrl+M`, `Ctrl+R`, `Ctrl+K`), connecting `CommandDispatcher`'s `openOverlay`/`openDrawer` hooks directly to the real components, and updating the status footer's pending checkpoint badge automatically from `host.watchTaskGraph()`.

## Scope

- All overlays and drawers must render cleanly via `pi-tui` `Component` interfaces inside `HarsiTuiApp` (respecting `ThemePalette` colors and terminal width).
- Masked secret input in `CustomProviderDrawer` must NEVER display plaintext API key characters in rendered lines (`•` masking only) while passing the real key to `host.manageCustomProviders({ action: "upsert", ... })`.
- `CheckpointModal` must handle `approve`, `reject`, `edit` (capturing edited text before calling `resolveCheckpoint`), and `defer` (closing modal while keeping checkpoint pending in footer badge).
- `SkillsDrawer` "insert into editor" action must append `/skill:<slug> ` cleanly into `EditorBar` and return focus to Main Chat.

## Acceptance Criteria

1. `CommandPaletteOverlay` (`Ctrl+P`) fuzzy-searches commands, workflows, skills, roles, and models, executes the selected action on `Enter`, and closes cleanly on `Esc`, verified via `HarsiTuiApp` virtual-terminal tests.
2. `ModelSwitcherOverlay` (`Ctrl+M` / `/model`) lists built-in + `custom.*` models with alias and `ModelProfile` badges and invokes `host.switchModel(id)` on selection; `RoleSwitcherOverlay` (`Ctrl+R` / `/role`) previews role tool/skill ceilings and invokes `host.switchRole(name)` on selection.
3. `CheckpointModal` (`Ctrl+K`) renders pending checkpoint / Tier-2 scorecard diffs, handles `approve`, `reject`, `edit`, and `defer` cleanly via `host.resolveCheckpoint(...)`, and keeps the status footer checkpoint badge synced with `host.watchTaskGraph()`, verified in a virtual-terminal test.
4. `CustomProviderDrawer` (`/custom-provider`) supports list, add/edit with **masked secret rendering** (verified that rendered output never leaks the raw API key), `/models` discovery, connection test, `models.dev` sync, and delete via `host.manageCustomProviders(...)`.
5. `SkillsDrawer` (`/skills`) supports list with `[G]`/`[P]`/`[S]` badges, preview, enable/disable toggle, create, delete, and inserting `/skill:<slug>` directly into `EditorBar` via `host.manageSkills(...)`.
6. All overlays and drawers are wired into `HarsiTuiApp` and exported from `packages/cli/src/index.ts`; zero direct `@earendil-works/pi-durable` or `@earendil-works/pi-ai` imports outside `packages/core/src/adapters/`; zero `as any` / `@ts-ignore` / `@ts-expect-error`; `npm run build && npm run typecheck && npm test` passes with zero errors across all 9 packages.
