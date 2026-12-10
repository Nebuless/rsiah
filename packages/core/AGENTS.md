# packages/core — durable runtime boundary

## Purpose

Owns everything that touches `@earendil-works/*`: the adapters, harness manifest schema, home bootstrap, durable documents, tier-3 digest pinning, and the `piHome` directory watcher. `@harsi/core` is the only package other packages may use for harness types.

## Ownership

`src/adapters/` owns all direct dependency imports (`durable.ts`, `ai.ts`, `chord.ts`, `schema.ts`, `telemetry.ts`, `index.ts`) plus `API-NOTES.md` (verified API facts; update it when a dependency is upgraded). `manifest.ts`, `bootstrap.ts`, `documents.ts`, `tier3-pin.ts`, `watcher.ts`, `host-client.ts` are ours to design.

## Local Contracts

- Adapter boundary: `@earendil-works/pi-durable` and `pi-ai` may be imported **only** under `src/adapters/`. `AiContext` aliases pi-ai's `Context`; `Context` is Chord's runtime context.
- Every Harness/Session/Conversation/Storage async call takes a Chord `Context` (`BACKGROUND_CONTEXT`); `Harness.open` leaves scheduling paused until `harness.resume()` or `conversation.submit()`.
- `manifest.ts`: `HarnessManifestSchema` + `validateHarnessManifest` + `loadHarnessManifest`; budgets `maxSessionTurns >= 1`, `maxWallClockMs >= 1000`, `maxCostUsd >= 0`, `maxSubagentDepth >= 1`, `maxConcurrentAgents >= 1`. `ModelProfileTier = "small" | "frontier"`.
- `bootstrap.ts` seeds `piHome` at `HARSI_SEED_TAG = "v1.0.0-seed"` and embeds `DEFAULT_TOOL_GUARDS_TS` (protected `credentials`, `trusted-projects.json`, tier-3 immutable paths, `sim` optimizer subdir).
- `tier3-pin.ts`: `TIER3_CORE_PATHS` + `TIER3_OPTIONAL_PATHS` digest pinning; any change to those digests is a tier-3 harness change, not a routine edit.
- `documents.ts`: `HARSI_CORE_DOCS` (`RsiSessionHarnessDoc`, `RsiFrictionDoc`, `GoalDoc`). Adding a doc means registering it here and in `HARSI_RSI_DOCS` where relevant.
- SQLite storage comes from `@earendil-works/pi-durable/storage/sqlite/node`; `node:sqlite` requires Node >= 22.19.0.

## Work Guidance

- Prefer re-exporting a verified dependency API over wrapping it; only wrap when we need invariants (validation, pinning, seeding).
- Record verified dependency behavior in `src/adapters/API-NOTES.md` with the version inspected; stale notes are worse than none.
- Do not add a new durable doc or manifest field without a migration/validation story for existing `piHome` data.

## Verification

- `npm run build` and `npx vitest run packages/core` (`adapter-isolation`, `dependency-pins`, `documents-conformance`, `bootstrap-tier3-watcher`, `durable-harness-smoke`).
- `adapter-isolation.test.ts` enforces the import boundary; a new direct dependency import outside `adapters/` fails it.

## Child DOX Index

No child docs. `src/adapters/API-NOTES.md` is reference material, not a DOX contract.
