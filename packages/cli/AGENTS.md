# packages/cli — composition root & TUI

## Purpose

Builds the live host from the other packages, renders the terminal UI on `@earendil-works/pi-tui`, and exposes headless commands (`doctor`, `replay`, `models`).

## Ownership

`main.ts` (argument parsing, `CliRunResult`), `live-runtime.ts` (`bootLiveHarsiHost`), `app.ts` + `app-input-lifecycle.ts` + `components/`/`overlays/`/`drawers/`/`dashboards/`/`keymap/`/`theme/`/`slots/` (TUI), `commands/` (parser + handlers), `doctor.ts`, `replay.ts`, `model-commands.ts`, `tui-adapter.ts`, `register-local.ts`. `PI-TUI-API-NOTES.md` records verified pi-tui facts.

## Local Contracts

- Flags: `--help`, `--prompt` (`-` reads stdin), `--print` (requires `--prompt`), `--json`, `--stream-json`, `--max-turns <n>` (positive integer), `--model`, `--role`, `--profile`, `--reasoning|--thinking`, `--pi-home`, `--workspace`, `--session-db`, `--engram-url`, `--resume|--continue`, `--no-sandbox`. Doctor adds `--fix`, `--json`; both accept `--pi-home`/`--engram-url`.
- Subcommands: `auth status` (credential presence per built-in provider, from `inspectBuiltinProviderCredentials`) and `models list|inspect|check|sync|set-default` (`sync [synthetic|openrouter|all]` writes the registry; `set-default <alias|provider/model>` selects the default). Positional counts are validated per action — keep parser and handler in sync.
- pi-tui 1.8.0 constraints: main-screen rendering is differential and **throws** if any line exceeds `terminal.columns` — every component must `truncateToWidth`. Suspend/resume uses `stop({ preserveScreen: true })` plus `captureRenderState`/`restoreRenderState`.
- No business logic here: guardrails, providers, memory, workflows, and RSI behavior belong to their packages. The CLI only wires and renders.
- Headless paths must stay non-interactive and exit with `CliRunResult.exitCode`.
- `--no-sandbox` is an explicit user choice; never enable it implicitly.

## Work Guidance

- New command: parser branch in `commands/parser.ts`, handler in `commands/handlers.ts`, test in `test/commands.test.ts`. New overlay: follow `overlays/index.ts` + `overlay-frame.ts` and add a `*-pty`/`overlays` test.
- Re-verify pi-tui behavior by inspection before relying on it; update `PI-TUI-API-NOTES.md` with the version and date.

## Verification

- `npx vitest run packages/cli` (pty tests included; they need a real terminal-capable environment).
- `node ./packages/cli/dist/main.js doctor` after `npm run build`.

## Child DOX Index

No child docs.
