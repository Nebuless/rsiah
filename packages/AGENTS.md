# packages/ — TypeScript workspace

## Purpose

Nine npm workspaces (`@harsi/*`, version 0.1.0) that make up the Harsi runtime: durable agent host, providers, sandboxed Python REPL bridge, guardrails, roles, workflows, memory, RSI loop, and the CLI/TUI.

| Package | Lines (src) | Owns |
| --- | --- | --- |
| `core` | ~1.8k | pi-durable/pi-ai adapters, manifest schema, bootstrap, documents, tier-3 pin, dir watcher |
| `guardrails` | ~1.7k | tier classifier, OS sandbox profiles, tool path/command guards, content scanner, standing notes |
| `providers` | ~2.1k | model registry, credential store, atomic fs, better-custom-bridge |
| `roles` | ~1.6k | built-in roles, discovery, project trust, SKILL.md parser, selectors |
| `repl` | ~4.5k | Python supervisor, prompt assembly, model profiles, MCP bridge, venv provisioning, extended coding tools |
| `workflows` | ~3.5k | workflow engine, canonical journal + replay, budgets, worktree, agent runner |
| `memory` | ~3.3k | Engram client, SQLite FTS5 fallback, Hermes capture, standing store, skill synthesis |
| `rsi` | ~8.2k | fast loop, measured workflows, rsiOptimize, canary, sim store, eval runner/CLI, host client impl |
| `cli` | ~18.7k | composition root, TUI (`@earendil-works/pi-tui`), doctor, replay, model commands |

Where to look first: `cli/src/main.ts` starts the CLI, `cli/src/app.ts` and `cli/src/tui-adapter.ts` connect the terminal interface, `core` integrates the model and durable harness, `repl` bridges the TypeScript runtime and Python kernel.

## Ownership

Each package owns its `src/` and `test/`. Cross-package behavior is owned by the package that exports the API; callers change, not the owner, when a dependency's contract is adequate.

## Local Contracts

- Every package exports through `src/index.ts` (barrel). Public imports use `@harsi/<pkg>`, which Vitest maps directly to `packages/<pkg>/src/index.ts`.
- Direct imports of `@earendil-works/pi-durable` / `pi-ai` are allowed only inside `packages/core/src/adapters/`; everything else imports `@harsi/core`. See `packages/core/src/adapters/API-NOTES.md`.
- TypeScript project references must stay acyclic. Build graph is declared in root `tsconfig.json`; keep `tsconfig.base.json` settings (`strict`, `noUncheckedIndexedAccess`, `NodeNext`) unchanged unless the whole repo changes.
- Tests: `test/**/*.test.ts` run under `vitest run`; oracle files are `test/**/*.oracle.ts` and run only under `vitest.oracle.config.ts` + `oracle-gaps`.
- `rsi` keeps several separate execution paths (measured workflow, fast loop, host client, eval runner); know which one you are changing.
- `dist/` is generated and untracked; never edit or commit it.

## Work Guidance

- Change the owning package first; add re-exports to its barrel only when the API is meant to be public.
- `cli` composes and renders. Business logic belongs in the owning package, not in `cli/src/app.ts` or handlers.
- Oracle-owned behavior follows the oracles workflow in the root `AGENTS.md`: propose laws, red first through the gap check, never weaken an oracle.

## Verification

- `npm run build` (tsc -b over all references).
- `npm run typecheck` (per-package `tsconfig.test.json`).
- `npx vitest run packages/<pkg>` for a single package.
- Oracle work goes through `npm run test:oracles` and then the root-documented gap check; a package script that invokes Vitest directly does not replace the gap check.

## Child DOX Index

- `packages/core/AGENTS.md` — adapter boundary, manifest/bootstrap/documents contracts, tier-3 pin, watcher.
- `packages/guardrails/AGENTS.md` — tier classification rules, sandbox profiles, tool guards, scanner.
- `packages/providers/AGENTS.md` — model registry, credential store env vars, atomic writes, custom transport.
- `packages/roles/AGENTS.md` — role/skill discovery, trust file, frontmatter lint, selectors.
- `packages/repl/AGENTS.md` — supervisor + socket protocol, prompt assembly, venv/kernel provisioning, MCP bridge.
- `packages/workflows/AGENTS.md` — engine, journal determinism, budgets, worktrees, review loop.
- `packages/memory/AGENTS.md` — Engram client, FTS5 fallback, Hermes capture, standing notes, safety.
- `packages/rsi/AGENTS.md` — fast loop, rsiOptimize, canary thresholds, sim store, evaluation reports.
- `packages/cli/AGENTS.md` — CLI flag parsing, TUI composition, doctor/replay, pi-tui constraints.
