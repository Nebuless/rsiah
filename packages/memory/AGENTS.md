# packages/memory — hot memory

## Purpose

Gives the agent durable memory: Engram as the preferred backend, embedded SQLite FTS5 as the day-1 fallback, Hermes live correction capture, standing notes, and skill synthesis from remembered lessons.

## Ownership

`engram-client.ts`, `fts5-store.ts`, `memory-store.ts`, `memory-extension.ts`, `hermes.ts`, `standing-store.ts`, `safety.ts`, `skill-synthesis.ts`, `types.ts`.

## Local Contracts

- One `MemoryStore` interface with two backends; Engram is used when reachable (version gate `MIN_ENGRAM_VERSION`), otherwise FTS5. Callers never branch on backend.
- Everything written to memory passes `safety.ts` (`assertContentSafe`, `assertObservationInputsSafe`) and provenance is recorded via `buildProvenance`.
- Standing notes are bounded: `MAX_STANDING_ENTRIES = 20`, `MAX_STANDING_CHARS = 2000`.
- Hermes thresholds are contract: `DEFAULT_REVIEW_TURN_THRESHOLD = 10`, `DEFAULT_REVIEW_TOOL_CALL_THRESHOLD = 15`, `DEFAULT_PRECOMPACT_FLUSH_TIMEOUT_MS = 60_000`; `flushBeforeCompact` must not block a turn past that timeout.
- Correction categories (`prohibition`, `preference`, `replacement`, `directive`, `correction`) are stored values; renaming one is a data migration.

## Work Guidance

- Memory is model input: keep injected context small and deduplicated (`formatMemoryContext`), and prefer synthesis over raw dumps.
- Never persist secrets or workspace file contents; safety scanning is not optional.

## Verification

- `npx vitest run packages/memory` (`engram-client`, `fts5-fallback`, `hermes-and-guards`, `memory-extension-e2e`).
- `memory-synthesis-and-standing.oracle.ts` through the gap check.

## Child DOX Index

No child docs.
