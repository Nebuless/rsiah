# TUI-2: Collapsed REPL Cards, Transcript, Editor Autocomplete & Command Parser

**Slug:** `tui-2-repl-cards-editor-autocomplete`  
**Master Spec Reference:** `specs/harsi-tui-SPEC.md` (Sections 2, 3.1, 3.2, 6.1, 6.2, 6.3, 7)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Implement Main Chat's core interactive components and command/skill parser in `packages/cli`:
1. **Collapsed Semantic REPL Action Cards** (`packages/cli/src/components/repl-card.ts`): 1-line summary (default), expandable raw Python + stdout/stderr + duration (`e` / `Enter`), inline syntax-colored unified diff (`d`), and `_last_out` spillover preview (`o`), plus custom tool renderer lookup from `TuiSlotRegistry`.
2. **Streaming Transcript Component** (`packages/cli/src/components/transcript.ts`): renders user messages, streaming Markdown assistant responses, and focusable/navigable `ReplCard` entries wired to `HarsiHostClient.watchConversation()`.
3. **Multi-Source Fuzzy Autocomplete Engine** (`packages/cli/src/components/autocomplete.ts`): `< 15 ms` fuzzy completion across `/` (commands, workflows, `/skill:<slug>` with `[cmd]`/`[wf]`/`[G]`/`[P]`/`[S]` badges), `@` (workspace files), `#` (roles), `$` (Engram `topic_key` memories), and `Tab` contextual argument completion (`/role <Tab>`, `/model <Tab>`, `/harness undo <Tab>`, `/sim <Tab>`).
4. **Editor Bar Component** (`packages/cli/src/components/editor-bar.ts`): wraps `pi-tui` input/editing + Bracketed Paste + live autocomplete popup + inline `Pipeline: N stages` preview badge when `->` chains are detected.
5. **Composable Skill Parser & Built-In Slash Command Dispatchers** (`packages/cli/src/commands/parser.ts` & `packages/cli/src/commands/handlers.ts`): parses all Section 6.3 built-in slash commands, inline `/role` + multi `/skill:<slug>` + `@file` stacking, and `->` pipeline chains, routing them to `HarsiHostClient` and `HarsiTuiApp` views/callbacks.

## Scope

1. **REPL Action Cards (`packages/cli/src/components/repl-card.ts`)**
   - Supports 4 display modes: `"collapsed"` (default), `"python"` (`e` / `Enter`), `"diff"` (`d`), `"spillover"` (`o`).
   - Aggregates nested tool calls (`fs.read`, `fs.edit`, `fs.write`, `sh.run`, `mem.*`, etc.) into a crisp 1-line summary (e.g., `Read 2 files · Edited src/auth.ts (+4 -2) · Ran npm test (exit 0, 1.8s)`) with live spinner glyph while running.
   - Renders themed unified diffs (`diffAdd` / `diffDel` theme roles), Python code + stdout/stderr + duration, `_last_out` spillover badge & preview, and delegates to `TuiSlotRegistry.findToolRenderer(name)` when registered.

2. **Transcript View (`packages/cli/src/components/transcript.ts`)**
   - Renders `HostConversationUpdate` entries + live `streamingText` + `nestedTools` into Main Chat.
   - Tracks focused `ReplCard` index so `e`, `d`, `o` keymap actions toggle the focused card cleanly and re-render via `HarsiTuiApp`.

3. **Multi-Source Fuzzy Autocomplete (`packages/cli/src/components/autocomplete.ts`)**
   - Consumes `AutocompleteIndex` (`commands`, `workflows`, `skills`, `roles`, `workspaceFiles`, `engramTopics`) plus optional skill scope badges (`[G]`/`[P]`/`[S]`) and descriptions.
   - Trigger prefixes: `/` (commands, workflows, `/skill:<slug>`), `@` (workspace files), `#` (roles), `$` (Engram topics), plus `Tab` contextual argument completion for `/role`, `/model`, `/harness undo`, `/sim`.
   - Performance invariant: fuzzy search over `5,000` workspace files completes in `< 15 ms`!

4. **Editor Bar (`packages/cli/src/components/editor-bar.ts`)**
   - Manages text buffer, cursor movement, Bracketed Paste (`\x1b[200~` ... `\x1b[201~`), Up/Down autocomplete selection, `Tab` completion acceptance, `Enter` submit, and an inline `Pipeline: N stages` badge whenever the current input parses as a `->` chain.

5. **Command & Composable Skill Parser + Handlers (`packages/cli/src/commands/parser.ts`, `packages/cli/src/commands/handlers.ts`)**
   - Parses:
     - Inline stacking: `/role reviewer /skill:security-audit /skill:ts-monorepo Check @src/auth.ts` -> `{ kind: "prompt", roleOverride: "reviewer", skills: ["security-audit", "ts-monorepo"], fileRefs: ["src/auth.ts"], body: "Check @src/auth.ts", rawInput }`
     - Pipeline chains (`->`): `/skill:scout-auth -> /skill:write-tests -> /review-loop` -> `{ kind: "pipeline", stages: [...] }`
     - All Section 6.3 built-in slash commands: `/scout`, `/parallel-scout`, `/oracle`, `/council`, `/review`, `/parallel-review`, `/review-loop`, `/deep-research`, `/workflow`, `/agents`, `/subagents`, `/role`, `/model`, `/custom-provider`, `/login`, `/logout`, `/skills`, `/skill:<slug>`, `/harness diff`, `/harness undo`, `/sim`, `/pause-rsi`, `/resume-rsi`, `/refine`, `/memory-pin`, `/preview-context`, `/goal`, `/heartbeat`, `/autonomous`, `/compact`, `/doctor`.
   - Dispatches commands to `HarsiHostClient` methods (`submitPrompt`, `switchModel`, `switchRole`, `getHarnessDiff`, `undoLastHarnessEdit`, `setRsiPaused`, `previewContext`, `listSimRecords`, `manageCustomProviders`, `manageSkills`, `runOAuthLogin`), custom commands registered in `TuiSlotRegistry`, and UI view-open callbacks (ready for TUI-3/TUI-4 overlays/drawers/dashboards).

6. **Wire into `HarsiTuiApp` (`packages/cli/src/app.ts`)**
   - Integrate `TranscriptView`, `EditorBar`, and `CommandDispatcher` into `HarsiTuiApp` so Main Chat renders real transcript + collapsed REPL cards + editor bar + live autocomplete popup, handles `e`/`d`/`o` on focused REPL cards, and dispatches submitted prompts/commands cleanly.

## Acceptance Criteria

1. `packages/cli/src/components/repl-card.ts` renders collapsed 1-line semantic summaries by default, toggles cleanly between collapsed -> expanded Python + stdout (`e`) -> inline syntax-colored diff (`d`) -> `_last_out` spillover (`o`), and respects custom renderers registered in `TuiSlotRegistry`, verified by a **PTY / virtual-terminal toggle test** inside `HarsiTuiApp`.
2. `packages/cli/src/components/autocomplete.ts` supports all 4 trigger prefixes (`/`, `@`, `#`, `$`) with source badges (`[cmd]`/`[wf]`/`[G]`/`[P]`/`[S]`) plus `Tab` contextual argument completion (`/role`, `/model`, `/harness undo`, `/sim`), AND a **5,000-file fuzzy benchmark test** passes in `< 15 ms` per query.
3. `packages/cli/src/components/editor-bar.ts` handles typing, Bracketed Paste, `Tab` autocomplete acceptance, `Enter` submission, and renders an inline `Pipeline: N stages` preview badge when a `->` chain is typed.
4. `packages/cli/src/commands/parser.ts` parses inline `/role` + multi `/skill:<slug>` + `@file` stacking, `->` pipeline chains, and all 30 Section 6.3 built-in slash commands cleanly with unit tests covering every category.
5. `packages/cli/src/commands/handlers.ts` dispatches built-in commands to `HarsiHostClient` and `TuiSlotRegistry` custom commands without crashing on malformed arguments, verified with unit & integration tests.
6. `HarsiTuiApp` integrates `TranscriptView`, `EditorBar`, and `CommandDispatcher` cleanly, all direct `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports remain strictly inside `packages/core/src/adapters/`, zero `as any` / `@ts-ignore` / `@ts-expect-error`, and `npm run build && npm run typecheck && npm test` passes with zero errors across all 9 packages.
