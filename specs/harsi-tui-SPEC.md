# `harsi` — Terminal UI & Operator DX Specification (`harsi-tui-SPEC.md`)

**Version:** 1.0.0 (Split from `harsi-SPEC.md` v1.3.0)  
**Companion Spec:** `harsi-agent-SPEC.md` (Headless Pi Durable Runtime & Host Contract)  
**Date:** December 6, 2026  
**Framework:** [`@earendil-works/pi-tui`](https://www.npmjs.com/package/@earendil-works/pi-tui) (Differential Rendering + CSI 2026 Synchronized Output)  
**Package:** `packages/cli`

---

## 1. Design Philosophy & Architectural Invariants

The `harsi` TUI is a **thin, stateless, maximally customizable terminal frontend** built on `@earendil-works/pi-tui`. It connects to the backend strictly through `HarsiHostClient` (`harsi-agent-SPEC.md` §10) and enforces five UI/UX invariants:

1. **Native Terminal Fidelity First:** Main Chat runs on `TuiMainScreen` so native terminal scrollback, native mouse text selection, terminal search, and clickable links work without hacks. Full-viewport interactive dashboards (`/workflow`, `/agents`, `/sim`, `/preview-context`) switch cleanly into `pi-tui`'s alternate-screen renderer and restore Main Chat on `Esc`.
2. **Zero-Flicker Streaming:** All updates render through `pi-tui`'s differential renderer wrapped in **CSI 2026 Synchronized Output**, preventing screen tearing during rapid token streaming, multi-agent Gantt updates, or live REPL output.
3. **Signal Over Boilerplate:** Because `repl_exec` is the model's sole tool, raw Python cells collapse by default into 1-line **semantic action cards** with instant expand (`e`) and inline diff (`d`) toggles.
4. **Zero "Ghost Edits":** Active role, model profile (`[small]`/`[frontier]`), harness Git SHA, session-local Fast-Loop overlay count, sandbox status, and spend are always visible in the persistent status footer, paired with 1-command `/harness diff`, `/harness undo`, and `/pause-rsi`.
5. **Maximal User Customization:** Themes (`theme.json`), keybindings (`keybindings.json`), status-footer widgets, header pills, and custom tool/entry renderers live in `~/.pi/harness/tui/` and hot-reload on save (`200 ms`) with zero restart.

---

## 2. Package Structure (`packages/cli`)

```text
packages/cli/
├── src/
│   ├── index.ts                      # CLI entrypoint (interactive TUI, --print, doctor, replay)
│   ├── app.ts                        # Hybrid TuiMainScreen / AltScreen controller & state reducer
│   ├── theme/
│   │   ├── loader.ts                 # Two-tier theme.json loader, schema validator & live hot-reload
│   │   └── defaults.ts               # Built-in default dark & light palettes
│   ├── keymap/
│   │   ├── loader.ts                 # keybindings.json loader, conflict detector & matchesKey() router
│   │   └── defaults.ts               # Default keymap table
│   ├── slots/
│   │   └── registry.ts               # Extension API: registerFooterSegment, registerHeaderPill, registerRenderer
│   ├── components/
│   │   ├── transcript.ts             # Streaming Markdown + collapsed semantic REPL action cards
│   │   ├── repl-card.ts              # 1-line summary, expandable Python/stdout/_last_out, inline diff view
│   │   ├── status-footer.ts          # Composable footer bar + live save-time validation diagnostics
│   │   ├── editor-bar.ts             # pi-tui Editor + Bracketed Paste + multi-source autocomplete popup
│   │   └── autocomplete.ts           # <15ms fuzzy engine for /, @, #, $ prefixes + Tab arg completion
│   ├── overlays/
│   │   ├── stack.ts                  # Modal overlay stack manager (push/pop, focus trap, Esc restore)
│   │   ├── command-palette.ts        # Ctrl+K fuzzy palette (commands, workflows, roles, skills)
│   │   ├── model-picker.ts           # /model overlay (OAuth/Custom badge, profile, ctx, price)
│   │   ├── role-picker.ts            # /role split-pane overlay (role list + capability ceiling preview)
│   │   ├── checkpoint-modal.ts       # Tier 2 RSI / workflow checkpoint diff + scorecard approval
│   │   └── project-trust.ts          # Compact 3-line .pi/harness/ trust prompt
│   ├── drawers/
│   │   ├── drawer-frame.ts           # Fixed-lower-edge 20-line bottom drawer container (responsive width)
│   │   ├── custom-provider.ts        # /custom-provider 2-pane workspace (better-custom v2.0+ UX)
│   │   └── skills-manager.ts         # /skills drawer ([G]/[P]/[S] badges, multi-select, batch move/delete)
│   ├── dashboards/                   # Alternate-screen full-viewport views
│   │   ├── workflow-gantt.ts         # /workflow & /agents live Gantt timeline + steer/stop/retry
│   │   ├── preview-context.ts        # /preview-context stacked token bar + section breakdown
│   │   └── sim-explorer.ts           # /sim auditable optimization log viewer
│   └── commands/
│       ├── parser.ts                 # Slash command, inline /skill:<slug> composition & -> chain parser
│       └── handlers.ts               # All built-in slash command dispatchers
```

---

## 3. Hybrid Screen Layout & Main Chat Ergonomics

### 3.1 Main Chat Layout (`TuiMainScreen`)

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ harsi v1.3 · ~/repos/acme-api             [role: developer] [sandbox: bwrap] │  <- Header Pills (customizable)
├──────────────────────────────────────────────────────────────────────────────┤
│ > Fix silent auth bypass when bearer token is empty and verify tests.        │  <- User Message
│                                                                              │
│ ▸ Edited src/auth.ts (+1 -1) · Ran pnpm test --filter auth (exit 0, 1.8s)    │  <- Collapsed REPL Card
│   [e: python | d: diff | o: _last_out]                                       │
│                                                                              │
│ Fixed the empty-token guard in src/auth.ts and verified 14/14 tests pass.    │  <- Streaming Markdown
│                                                                              │
├──────────────────────────────────────────────────────────────────────────────┤
│ ❯ /role reviewer /skill:security-audit @src/auth.ts█                         │  <- pi-tui Editor + Autocomplete
│   ┌─ Autocomplete ─────────────────────────────────────────────────────────┐ │
│   │ /skill:security-audit   [G] Audit auth & input validation edge cases   │ │
│   │ /skill:ts-monorepo      [P] Navigate Turborepo packages & typecheck    │ │
│   └────────────────────────────────────────────────────────────────────────┘ │
├──────────────────────────────────────────────────────────────────────────────┤
│ custom.ollama/qwen3-14b [small] │ harness@e4f5g6h (+1 note) │ 18.4k/64k $0.04│  <- Composable Status Footer
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 Collapsed Semantic REPL Cards (`components/repl-card.ts`)
Each `repl_exec` turn subscribes to `docs["pi.live"].nestedTools` and renders three toggleable states:
1. **Collapsed (Default):** 1-line summary aggregating nested host calls (e.g., `Read 2 files · Edited src/auth.ts (+4 -2) · Ran pnpm test (exit 0, 1.8s)`), with a live `Loader` spinner while executing.
2. **Expanded Python (`e` / `Enter`):** Shows syntax-highlighted Python cell code, streamed stdout/stderr, duration, and a badge if stdout spilled over into `_last_out` (pressing `o` previews `_last_out`).
3. **Inline Diff (`d`):** Renders syntax-highlighted unified diffs (`diffAdd` / `diffDel` theme tokens) for every `fs.edit` / `fs.write` executed inside that cell—making Python-driven edits read as cleanly as native tool edits.

### 3.3 Persistent Status Footer & Live Diagnostics
- Renders ordered segments registered via `tuiHost.registerFooterSegment(id, priority, renderFn)`.
- Default segments: `model + [small|frontier]` -> `harness@shortSha (+N session notes)` -> `sandbox badge` (red warning if `--no-sandbox`) -> `RSI PAUSED` badge (when paused) -> `pending checkpoint` badge (clickable/`Ctrl+A`) -> `ctx tokens / window` + `$cost`.
- When the live file watcher detects invalid YAML frontmatter, an unknown role tool selector, or a `scanContent()` violation on save, a non-blocking diagnostic strip appears above the footer naming the exact file and line.

---

## 4. Maximum Customization (`~/.pi/harness/tui/`)

### 4.1 Two-Tier Hot-Reloaded Theme (`tui/theme.json`)
Separates raw color variables from semantic UI roles (validated against a JSON Schema; hot-reloads in `200 ms` on save):

```json
{
  "$schema": "./theme-schema.json",
  "name": "harsi-midnight",
  "vars": {
    "accent": "#5ea8ff",
    "muted": "#8b949e",
    "ok": "#3fb950",
    "warn": "#d29922",
    "err": "#f85149",
    "surface": "#161b22",
    "surfaceHi": "#21262d"
  },
  "roles": {
    "headerPillBg": "surfaceHi",
    "replCardBg": "surface",
    "replCardAccent": "accent",
    "diffAdd": "ok",
    "diffDel": "err",
    "overlayBorder": "accent",
    "drawerBorder": "muted",
    "badgeSmall": "warn",
    "badgeFrontier": "accent",
    "footerText": "muted",
    "diagnosticError": "err"
  }
}
```

### 4.2 Customizable Keybindings (`tui/keybindings.json`)

| Action ID | Default Key | Scope | Behavior |
| :--- | :--- | :--- | :--- |
| `palette.open` | `ctrl+k` | Global | Open Command Palette overlay |
| `checkpoint.open` | `ctrl+a` | Global | Open pending Tier 2 / workflow checkpoint approval overlay |
| `repl.togglePython` | `e` | Focused REPL card | Toggle raw Python + stdout expansion |
| `repl.toggleDiff` | `d` | Focused REPL card | Toggle inline unified diff view |
| `repl.toggleSpillover` | `o` | Focused REPL card | Preview `_last_out` spillover buffer |
| `overlay.dismiss` | `escape` | Overlay / Drawer / AltScreen | Pop top overlay or return to Main Chat |
| `autocomplete.accept` | `tab` | Editor | Accept highlighted completion or open argument `SelectList` |
| `agent.steer` / `stop` / `retry` | `s` / `x` / `r` | `/workflow` & `/agents` | Steer, abort, or retry selected subagent |

### 4.3 Extension UI Slot API (`slots/registry.ts`)
User plugins under `~/.pi/harness/tui/widgets/*.ts` (Tier 2) can customize the TUI without forking `packages/cli`:
- `tuiHost.registerFooterSegment(id, priority, (status) => SegmentText | null)`
- `tuiHost.registerHeaderPill(id, priority, (status) => Pill | null)`
- `tuiHost.registerToolRenderer(namespaceFn, (call, theme) => Component)` (e.g., custom sparkline or table renderer for a custom `sh.run` or `mem.search` call)
- `tuiHost.registerSlashCommand({ name, description, argsHint, completeArgs?, run })`

---

## 5. Overlays, Bottom Drawers & Full-Screen Dashboards

### 5.1 Modal Overlay Stack (`overlays/stack.ts`)
Overlays render cleanly on top of the active screen via `pi-tui`'s overlay API, trapping keyboard focus and restoring scroll position on `Esc`:
- **Command Palette (`Ctrl+K`):** Single fuzzy `SelectList` indexing all slash commands, workflows, roles, and composable `/skill:<slug>` entries with live keybinding badges.
- **`/model` Picker:** Fuzzy list showing `OAuth` vs. `Custom` badge, resolved `ModelProfile` (`[small]`/`[frontier]`), context window, and token pricing. Selecting updates `pi.agent.model` for the next turn.
- **`/role` Picker:** Split-pane overlay—role list on the left; live capability preview (`model` alias, `tools` allowlist, `skills`, `sandbox: ro|rw`, prompt excerpt) on the right.
- **Tier 2 Checkpoint Approval (`Ctrl+A`):** Displays unified diff, `rsiOptimize` probe scorecard (`regressionPassRate`, `ΔS`, `retryDelta`, `costDelta`), and SIM rationale with `[Approve (a) / Reject (r) / Edit (e) / Defer (Esc)]`.
- **Project Trust Modal:** Compact 3-line summary of `<repo>/.pi/harness/` contents (`2 roles, 1 skill, 0 plugins`) with `[Trust once / Always trust / Ignore]`.

### 5.2 Fixed-Lower-Edge 20-Line Bottom Drawers (`drawers/`)
Anchored to the input area with a stable lower edge (shrinking gracefully on small terminals, switching from 2-pane to single-pane below `100` cols):
- **`/custom-provider` (`better-custom` v2.0+ UX):** Searchable provider list on left, structured inspector on right. `+ Add provider` (`Ctrl+N`) launches either the 2-step `models.dev` catalog wizard or the 2-step custom endpoint wizard (connection settings -> `/models` auto-discovery + `Space` check + `Right` per-model metadata editor).
- **`/skills` Manager (`pi-hermes-memory` UX):** Fuzzy search by skill slug, single-list view with `[G]` global / `[P]` project / `[S]` session badges, `Space` multi-select, batch move (`g` global / `p` project with conflict-safe partial success), and batch delete (`d` with single confirmation).

### 5.3 Alternate-Screen Dashboards (`dashboards/`)
- **`/workflow` & `/agents` Gantt Inspector:** Live tree of active/completed workflow runs and subagents backed by `watchTaskGraph()`, rendering proportional Gantt phase bars, nested `repl_exec` tool trees, live USD spend, checkpoint banners, and `s`/`x`/`r` hotkeys.
- **`/preview-context`:** Stacked horizontal token-budget bar + per-section breakdown (`core`, `repl-primer`, `memory-policy`, `STANDING.md`, `role`, `addenda`, `goal`, `messages`) with an explicit **prompt-cache prefix lock line** so small-model context usage is transparent.
- **`/sim [root_cause_id]`:** Searchable table of `SimRecord` attempts (`promoted`, `rejected_in_probe`, `reverted_in_prod`) with expandable diff and contrastive outcome notes.

---

## 6. Composable Skills & Multi-Source Fuzzy Autocomplete

### 6.1 Composable Skill Syntax (`commands/parser.ts`)
Every discovered `SKILL.md` (global, project, or session-local) auto-registers as `/skill:<slug>`:
- **Inline Stacking:** Combine a role, multiple skills, and file mentions in one prompt:
  ```text
  /role reviewer /skill:security-audit /skill:ts-monorepo Check @src/auth.ts
  ```
  Parsed into `{ roleOverride: "reviewer", skills: ["security-audit", "ts-monorepo"], fileRefs: ["src/auth.ts"], body: "Check src/auth.ts" }` and sent via `host.submitPrompt(...)`.
- **Pipeline Chaining (`->`):** Chaining skills or workflows with `->` (e.g., `/skill:scout-auth -> /skill:write-tests -> /review-loop`) shows an inline preview badge (`Pipeline: 3 stages`) above the editor and dispatches as a journaled `wf.pipeline()` run.

### 6.2 Multi-Source `Editor` Autocomplete (`components/autocomplete.ts`)
Low-latency (`< 15 ms`) fuzzy popup triggered inside `pi-tui`'s `Editor`:

| Trigger Prefix | Source | Display & Insertion Behavior |
| :--- | :--- | :--- |
| **`/`** | Commands, workflows, `/skill:<slug>` | Fuzzy matches name + description; shows `[cmd]`, `[wf]`, or `[G]/[P]/[S]` skill badge + argument hints |
| **`@`** | Workspace files (`.gitignore`-aware) | Fuzzy path match; inserts relative path `@src/auth.ts` |
| **`#`** | Discovered roles | Inserts `#reviewer` or expands `/role reviewer` |
| **`$`** | Engram `topic_key` memories | Inserts `$architecture/auth-model` to hint targeted memory recall |
| **`Tab` after command** | Contextual argument provider | Opens inline `SelectList` for `/role <Tab>`, `/model <Tab>`, `/harness undo <Tab>`, `/sim <Tab>` |

### 6.3 Complete Built-In Slash Command Surface
- **Workflows & Agents:** `/scout`, `/parallel-scout`, `/oracle`, `/council`, `/review`, `/parallel-review`, `/review-loop`, `/deep-research`, `/workflow`, `/agents`, `/subagents`
- **Customization & Skills:** `/role`, `/model`, `/custom-provider`, `/login`, `/logout`, `/skills`, `/skill:<slug>`
- **RSI, Memory & Diagnostics:** `/harness diff`, `/harness undo`, `/sim`, `/pause-rsi`, `/resume-rsi`, `/refine`, `/memory-pin`, `/preview-context`, `/goal`, `/heartbeat`, `/autonomous`, `/compact`, `/doctor`

---

## 7. TUI Implementation Phases & PTY Verification Matrix

| Stage | Deliverables | PTY / Unit Verification Tests |
| :--- | :--- | :--- |
| **TUI-1: Hybrid Shell, Theme & Keymap** | `app.ts`, `TuiMainScreen` + AltScreen switcher, `theme.json` + `keybindings.json` hot-reload, `slots/registry.ts`, `status-footer.ts` | CSI 2026 frame snapshot test; live `theme.json` save triggers color reload without restart; custom footer widget registration test |
| **TUI-2: Collapsed REPL Cards & Editor Autocomplete** | `repl-card.ts` (summary / `e` Python / `d` diff / `o` spillover), `editor-bar.ts`, `autocomplete.ts` (`/` `@` `#` `$` + Tab args), `commands/parser.ts` (`/skill:` + `->` chains) | PTY test toggling collapsed -> Python -> inline diff; `< 15 ms` fuzzy benchmark on 5,000-file repo; inline multi-skill + `->` pipeline parser unit tests |
| **TUI-3: Overlays & 20-Line Bottom Drawers** | `overlays/stack.ts`, `Ctrl+K` palette, `/model`, `/role`, Tier 2 checkpoint modal, project trust modal, `/custom-provider` drawer, `/skills` batch manager | PTY tests for overlay focus trap + `Esc` scroll preservation; responsive 120-col vs 80-col `/custom-provider` drawer test; `/skills` multi-select batch move test |
| **TUI-4: Alt-Screen Dashboards** | `/workflow` + `/agents` Gantt inspector (`s`/`x`/`r` hotkeys), `/preview-context` token bar, `/sim` explorer | PTY tests for live Gantt updates, checkpoint `a`/`r` approval round-trip, and `/preview-context` section token accuracy |
