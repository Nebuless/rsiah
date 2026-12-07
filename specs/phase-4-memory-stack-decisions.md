# Phase 4 Decisions: Memory Stack (`Engram` + FTS5 Fallback + `Hermes`)

1. **Engram HTTP Protocol & Version Handshake (`>= 3.7.2`):**
   - `EngramClient` probes `GET /compatibility` expecting JSON containing a version string (e.g. `{ version: "3.7.2", compatible: true }`) and parses semver strictly (`major > 3 || (major === 3 && (minor > 7 || (minor === 7 && patch >= 2)))`).
   - Any connection refusal, timeout, non-2xx response, or semver `< 3.7.2` causes `MemoryStore` to fall back seamlessly to `local_fts_fallback` without crashing startup.

2. **Embedded SQLite FTS5 (`local_fts_fallback`) + `cognee_outbox`:**
   - Implemented with Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) so Day-1 recall works with zero external daemons or native compilation.
   - `cognee_outbox` is created in the same SQLite DB and populated on every durable save/summary so v1.1 Cognee graph indexing can consume it asynchronously.

3. **Post-Save Byte-for-Byte Verification:**
   - Every `save()` computes `Buffer.from(content, "utf8")` and reads back the observation via `getObservation(id)` to assert `Buffer.compare(expectedBytes, actualBytes) === 0`, catching encoding corruption or silent server truncation immediately.

4. **Pi Durable `CompactionTask` / `beforeCompact` Hook:**
   - Verify exact hook API in `packages/core/src/adapters/durable.ts` (`CompactionTask`, `hookTask`, `CompactionHooks`) and export any additional compaction helpers through `packages/core/src/adapters/` so `packages/memory` never imports `@earendil-works/pi-durable` directly.

5. **Trigram Jaccard Similarity (`>= 0.72`):**
   - Normalize whitespace/case and strip Markdown heading/punctuation noise before computing 3-character (or token+char) shingles; verify threshold `>= 0.72` reliably blocks paraphrased/near-duplicate `SKILL.md` entries while permitting distinct domain skills.

6. **Typechecking & Acyclic Package Graph:**
   - `@harsi/memory` depends only on `@harsi/core` and `@harsi/guardrails` (and optional peer/test wiring with `@harsi/repl` in integration tests).
   - Add `packages/memory/tsconfig.test.json` and wire it into root `package.json`'s `typecheck` script.
