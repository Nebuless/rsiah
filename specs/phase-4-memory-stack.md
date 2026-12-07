# Phase 4: Memory Stack (`Engram` + Embedded FTS5 Fallback + `Hermes` Live Capture)

**Slug:** `phase-4-memory-stack`  
**Master Spec Reference:** `specs/harsi-agent-SPEC.md` (Sections 1.1, 1.2, 2, 4.1, 8.1, 10, 11)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Implement `packages/memory` (`@harsi/memory`) providing the three-tier v1.0 memory stack:
1. Authoritative **Engram (`>= 3.7.2`)** HTTP adapter with `GET /compatibility` version handshake, `mem_current_project`, provenance stamping, `scanContent()` safety gate, and post-save `mem_get_observation` byte-for-byte integrity verification.
2. Embedded **SQLite FTS5 Day-1 fallback** (`local_fts_fallback`) + v1.1 **`cognee_outbox`** stub table whenever Engram is absent or incompatible.
3. **Hermes** live capture: inline correction detector, periodic review trigger (`10` turns / `15` tool calls), `beforeCompact` `mem_session_summary` flush (`60,000 ms` timeout cap), duplicate-guarded `SKILL.md` synthesis (trigram Jaccard `>= 0.72` block), `STANDING.md` cap enforcement (`<= 20` entries, `<= 2,000` chars), `<memory-context>` safe rendering, and Pi Durable `MemoryExtension` wiring all `mem.*` REPL tools.

## Scope

1. **Hot Memory: Engram (`>= 3.7.2`) Adapter & Embedded FTS5 Fallback (`packages/memory/`)**
   - **`packages/memory/src/engram-client.ts`:**
     - `checkCompatibility()`: executes `GET /compatibility`, parses semver version, and enforces `>= 3.7.2` (returning `{ compatible: false, reason }` if unreachable, non-2xx, or version `< 3.7.2`).
     - Supports `mem_current_project`, `mem_search`, `mem_timeline`, `mem_get_observation`, `mem_save` (topic-key upsert across sessions + provenance stamping `{ sessionId, conversationId, project, role, model, source, createdAt }`), and `mem_session_summary`.
     - **Post-Save Byte Check:** After `mem_save`, fetches the stored record via `mem_get_observation(id)` and verifies exact UTF-8 byte equality (Buffer comparison / SHA-256) of saved content, throwing `MemoryPostSaveVerificationError` on silent truncation or mutation.
     - Runs `scanContent()` from `@harsi/guardrails` before every write; rejects secrets, Unicode tags/bidi, XML breakouts, and prompt-injection/exfiltration payloads with `MemorySafetyError`.
   - **`packages/memory/src/fts5-store.ts`:**
     - Uses Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) to initialize:
       - `local_fts_fallback` + FTS5 virtual index (`local_fts_fallback_fts`) with synchronized triggers, supporting `topic_key` upsert across sessions, project scoping, BM25 FTS5 `search()`, chronological `timeline()`, exact `getObservation()`, `save()`, and `saveSessionSummary()`.
       - `cognee_outbox` table (`id`, `observation_id`, `project`, `topic_key`, `payload_json`, `status`, `created_at`) populated on every durable save/summary so v1.1 Cognee cold graph worker has a clean outbox queue.
     - Enforces the same `scanContent()` write gate and post-save byte-check verification.
   - **`packages/memory/src/memory-store.ts`:**
     - Unified `MemoryStore` factory that runs the Engram `GET /compatibility` (`>= 3.7.2`) handshake when `engramUrl` is provided and automatically falls back to `local_fts_fallback` when Engram is absent, unreachable, or `< 3.7.2`, reporting `activeBackend: "engram" | "fts5_fallback"` and diagnostics.
     - Renders recalled observations inside `<memory-context>...</memory-context>` (`formatMemoryContext()`), escaping any embedded `</memory-context>` breakout sequences and filtering/redacting unsafe content via `scanContent()`.

2. **Hermes Live Capture & Safety Guards (`packages/memory/`)**
   - **`packages/memory/src/hermes.ts`:**
     - `detectInlineCorrection(userText)`: identifies explicit user corrections/preferences (e.g., `"actually, ..."`, `"no, don't ..."`, `"never use ..."`, `"always use ..."`, `"instead of X, use Y"`, `"wrong, ..."`, `"remember to ..."`) while avoiding false positives on ordinary queries/code; returns `{ detected, confidence, category, normalizedRule }`.
     - Periodic review tracker: counts turns and tool calls per conversation and triggers a review event whenever `turnsSinceReview >= 10 || toolCallsSinceReview >= 15`, resetting counters upon review.
     - `flushBeforeCompact(...)`: flushes a structured session summary via `mem_session_summary` with a strict `60,000 ms` (configurable for tests) timeout cap using `AbortController` / race timer so compaction never hangs when storage is slow or unresponsive.
   - **`packages/memory/src/skill-synthesis.ts`:**
     - Computes trigram Jaccard similarity (`trigramJaccard(a, b)`) over normalized text against all existing `<piHome>/harness/skills/*/SKILL.md` files.
     - `synthesizeSkill({ piHome, slug, title, content, description?, threshold? })` (default threshold `0.72`):
       - Validates `slug` (no path traversal) and runs `scanContent()` on `content` (blocks secrets/injections).
       - Blocks duplicate synthesis whenever Jaccard similarity against any existing skill is `>= 0.72`, returning `{ written: false, blockedReason: "duplicate", matchedSlug, similarity }` (without overwriting or creating the file).
       - Writes `<piHome>/harness/skills/<slug>/SKILL.md` cleanly when unique and safe.
   - **`packages/memory/src/standing-store.ts`:**
     - `appendStandingEntry(standingPath, entryText)` and `updateStandingDocument(standingPath, content)` backed by `@harsi/guardrails`'s `validateStandingMarkdown()`: strictly enforces `<= 20` entries, `<= 2,000` chars, and `scanContent()` clean, rejecting any write that would violate the cap (leaving the file unchanged on failure).

3. **Pi Durable `MemoryExtension` & Doctor Integration**
   - **`packages/memory/src/memory-extension.ts`:**
     - Implements `createMemoryExtension(options)` returning a Pi Durable extension registering `mem.current_project`, `mem.search`, `mem.timeline`, `mem.get`, `mem.save`, and `mem.summary` tools (`callers: ["tools"]`) routed cleanly from `repl_exec` via `api.executeTool()`.
     - Hooks conversation turns to run inline correction detection (saving captured corrections to hot memory with provenance) and track periodic review thresholds (`10` turns / `15` tool calls).
     - Hooks Pi Durable `CompactionTask` (`beforeCompact` via `hookTask` / `CompactionHooks` exported through `packages/core/src/adapters/`) to run `mem_session_summary` flush within the `60,000 ms` timeout cap before compaction proceeds.
   - **`packages/cli/src/doctor.ts`:**
     - Enhances `checkEngramAndFts5` to support an optional `engramUrl` `GET /compatibility` (`>= 3.7.2`) HTTP probe in addition to binary + SQLite FTS5 verification.
   - **Workspace Wiring:**
     - Add `packages/memory` (with `tsconfig.json` and `tsconfig.test.json`) to root `package.json` (`workspaces`, `build`, `typecheck`, `test`) and root `tsconfig.json` references.
     - Keep ALL direct imports of `@earendil-works/pi-durable` and `@earendil-works/pi-ai` strictly inside `packages/core/src/adapters/`.
     - Zero `as any`, `@ts-ignore`, or `@ts-expect-error` in source or test files.

## Non-Goals (Deferred to Phase 5 / v1.1)

- Actual Cognee async graph-indexing worker process (v1.1 — Phase 4 creates and populates `cognee_outbox` only).
- SIM optimizer log (`sim/sim-log.jsonl`) and RSI canary rollback consuming correction events (Phase 5).

## Acceptance Criteria

1. `packages/memory` implements the Engram (`>= 3.7.2`) HTTP adapter with `GET /compatibility` version handshake (accepting `>= 3.7.2`, rejecting `< 3.7.2` or unreachable servers), `mem_current_project`, provenance stamping, `scanContent()` write blocking, and post-save `mem_get_observation` byte-for-byte integrity verification (throwing `MemoryPostSaveVerificationError` when a server mutates/truncates saved bytes).
2. A **2-session Engram upsert test** runs against a real local mock HTTP Engram server across 2 separate sessions/conversations: Session 1 saves a keyed observation (`topicKey`), Session 2 updates the same `topicKey` (verifying upsert rather than duplicate rows, updated provenance, and post-save byte check), and recalls it via `mem.search` / `mem.timeline` / `mem.get` rendered inside `<memory-context>` (escaping any breakout attempts).
3. A **missing-Engram FTS5 fallback test** verifies that when Engram is absent, unreachable, or incompatible (`< 3.7.2`), `MemoryStore` automatically falls back to embedded SQLite `local_fts_fallback` (WAL + FTS5), supports `mem.save` (topicKey upsert across sessions + post-save byte check), `mem.search` (FTS5 BM25 ranking), `mem.timeline`, `mem.get`, and `mem.summary`, AND enqueues records into `cognee_outbox`.
4. **Hermes inline correction detection & periodic review:** detects explicit user corrections (and saves them via `MemoryExtension` with provenance while ignoring normal prompts), and triggers periodic review at `10` turns or `15` tool calls.
5. **Pre-compaction flush (`beforeCompact`):** integrates with Pi Durable compaction so triggering compaction flushes `mem_session_summary` before compaction completes, AND a timeout-cap test verifies that a hung memory store is aborted cleanly at the configured timeout cap (default `60,000 ms`) without wedging compaction.
6. **Duplicate-guarded `SKILL.md` synthesis:** `synthesizeSkill()` writes unique safe skills to `<piHome>/harness/skills/<slug>/SKILL.md`, blocks unsafe content via `scanContent()`, and blocks duplicate/near-duplicate skills whose trigram Jaccard similarity against an existing `SKILL.md` is `>= 0.72` (while allowing genuinely distinct skills `< 0.72`).
7. **`STANDING.md` cap enforcement:** `appendStandingEntry()` / `updateStandingDocument()` enforces `<= 20` entries, `<= 2,000` chars, and `scanContent()` clean, rejecting the 21st entry, rejecting `> 2,000` chars, and rejecting secret/injection payloads while leaving the file unmodified.
8. `MemoryExtension` wires all `mem.*` tools (`current_project`, `search`, `timeline`, `get`, `save`, `summary`) cleanly into `repl_exec` via Pi Durable `api.executeTool()`, `harsi doctor` supports optional `engramUrl` compatibility checks, all direct `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports remain strictly inside `packages/core/src/adapters/`, and `npm ci && npm run build && npm run typecheck && npm test` passes with zero errors across all packages (`core`, `guardrails`, `providers`, `repl`, `roles`, `workflows`, `memory`, `cli`).
