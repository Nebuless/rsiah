# Phase 0: Dependency Spike & Adapter Boundary (`phase-0-dependency-spike`)

Derived from [harsi-agent-SPEC.md](./harsi-agent-SPEC.md) (Sections 1.3, 2, 11).

## Goal
Bootstrap the `harsi` TypeScript monorepo, install and exact-pin all five `@earendil-works/*` core packages, verify their actual `.d.ts` APIs, isolate all `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports inside `packages/core/src/adapters/`, and prove the durable SQLite runtime works end-to-end with a deterministic smoke test.

## Scope & Deliverables
1. Root npm workspace configuration (`package.json`, `package-lock.json`, `tsconfig.base.json`, `tsconfig.json`, `vitest.config.ts`) targeting Node.js `>= 22.19.0`, ESM (`"type": "module"`), TypeScript `strict: true`.
2. Scaffold all 8 TypeScript workspace packages matching Section 2 of `harsi-agent-SPEC.md`:
   - `@harsi/core` (`packages/core`)
   - `@harsi/providers` (`packages/providers`)
   - `@harsi/guardrails` (`packages/guardrails`)
   - `@harsi/repl` (`packages/repl`)
   - `@harsi/roles` (`packages/roles`)
   - `@harsi/workflows` (`packages/workflows`)
   - `@harsi/memory` (`packages/memory`)
   - `@harsi/rsi` (`packages/rsi`)
3. Pin exact versions (no `^`, `~`, or range operators) for:
   - `@earendil-works/pi-durable`: `"1.8.0"`
   - `@earendil-works/pi-ai`: `"1.8.0"`
   - `@earendil-works/chord`: `"1.8.0"`
   - `@earendil-works/pi-schema`: `"1.8.0"`
   - `@earendil-works/pi-telemetry`: `"1.8.0"`
4. Build `packages/core/src/adapters/` against the real installed `.d.ts` definitions from `node_modules/@earendil-works/*`, providing clean typed adapter modules for:
   - `pi-durable` runtime primitives (Harness/storage/SQLite, Registry, Document, defineTool, Task, Signal, ExecutionEnv, conversation fork/resume, faux/mock provider helpers as exported by `1.8.0`)
   - `pi-ai` model/provider primitives (Models registry, provider config, message/stream types as exported by `1.8.0`)
   - `pi-schema`, `pi-telemetry`, and `chord` wrappers/re-exports
   - `packages/core/src/adapters/API-NOTES.md` documenting the exact verified exports and any naming/signature deltas between `harsi-agent-SPEC.md` prose and `@earendil-works/*@1.8.0`.
5. Export the adapter surface cleanly from `packages/core/src/index.ts`.
6. Write automated Vitest verification tests in `packages/core/test/`.

## Acceptance Criteria
1. `package.json` defines npm workspaces for `packages/*`, declares `"engines": { "node": ">=22.19.0" }`, and exposes root `typecheck` and `test` scripts.
2. All five core dependencies (`@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/chord`, `@earendil-works/pi-schema`, `@earendil-works/pi-telemetry`) are installed and pinned to exact version `"1.8.0"` (no `^`, `~`, `>=`, or `*`) with a committed `package-lock.json`.
3. All 8 workspace packages (`core`, `providers`, `guardrails`, `repl`, `roles`, `workflows`, `memory`, `rsi`) exist under `packages/` with valid `package.json`, `tsconfig.json`, and `src/index.ts` entrypoints.
4. Every direct import from `@earendil-works/pi-durable` and `@earendil-works/pi-ai` in the repository resides strictly inside `packages/core/src/adapters/` (verified by an automated boundary test).
5. `packages/core/src/adapters/` compiles against real installed `.d.ts` declarations under TypeScript `strict: true` with zero `as any` / `@ts-ignore` / `@ts-expect-error` bypasses, and includes `packages/core/src/adapters/API-NOTES.md` documenting verified 1.8.0 exports and any deltas from `harsi-agent-SPEC.md`.
6. Running `npm ci && npm run typecheck` from the repo root exits `0` with zero errors.
7. A SQLite-backed durable `Harness` + deterministic fake/faux provider smoke test opens a harness on a temporary SQLite file, executes a model turn (including a tool call if supported cleanly by the harness API), closes and reopens the harness against the same SQLite file, and verifies persisted conversation state/transcript survives restart.
8. Running `npm test` from the repo root exits `0` and passes the dependency-pin test, adapter-isolation boundary test, and SQLite durable harness smoke test.

## Exclusions (Deferred to Later Phases)
- OAuth, `FileCredentialStore`, `better-custom-bridge`, `scanContent()`, OS sandbox, `harsi doctor` (Phase 1)
- Python `harsi_kernel`, `repl_exec` supervisor (Phase 2)
- Role parser, workflow journal `wf_steps` (Phase 3)
- Engram / Hermes memory (Phase 4)
- RSI / SIM / `harsi replay` (Phase 5)
