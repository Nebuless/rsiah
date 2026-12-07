# Phase 2: Sandboxed Python REPL & Small-Model Ergonomics

**Slug:** `phase-2-sandboxed-python-repl`  
**Master Spec Reference:** `specs/harsi-agent-SPEC.md` (Sections 1.3, 2, 3, 4, 10, 11)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Implement the OS-sandboxed persistent Python REPL (`python/harsi_kernel` + `packages/repl`), the underlying host coding tools (`ExtendedCodingTools`, `callers: ["tools"]`), the sole model-facing `repl_exec` tool (`callers: ["model"]`), HMAC-authenticated Unix-socket JSON-RPC 2.0 IPC, turn-boundary `cloudpickle`+zstd snapshotting with `conversation.fork()` restore and compaction GC, small open-weights model ergonomics (`ModelProfile`, `ToolArgumentError`, `_last_out`, `tools.describe()`), and cache-stable 8-section prompt assembly with `previewContext()`.

## Scope

1. **Embedded Python Kernel (`python/harsi_kernel/`)**
   - `python/harsi_kernel/pyproject.toml` targeting Python `>= 3.12` with dependencies `ipython>=8.29`, `cloudpickle>=3.1`, `pydantic>=2.10`, and zstd compression (`zstandard>=0.23; python_version < '3.14'`, using `zstandard` when installed and Python 3.14 stdlib `compression.zstd` otherwise so Python 3.12–3.14 all install cleanly via `uv` or `pip` without native compiler failures).
   - `python/harsi_kernel/worker.py`:
     - Persistent IPython `InteractiveShell` (`autoawait = True`) running on an execution thread with a dedicated daemon I/O thread.
     - Connects to host-owned Unix domain socket `<piHome>/run/repl-<convId>.sock` (or receives socket path via CLI/env) and reads the 32-byte CSPRNG `sessionToken` from **stdin** (never CLI args or env vars).
     - Performs HMAC-SHA256 challenge/response handshake over the socket before accepting any RPC calls; closes immediately on invalid MAC.
     - Wire framing: 4-byte big-endian `uint32` length prefix (max `64 MiB`) + UTF-8 JSON-RPC 2.0 messages.
     - Supported RPC methods:
       - Host -> Worker: `exec`, `interrupt`, `snapshot`, `restore`, `gc`, `configure` (e.g., `modelProfile`, `allowedNamespaces`, `guidanceDir`, `spillDir`, `wfResults` injection).
       - Worker -> Host: `tool_call` (request/response), `stream_output` (notification).
     - Small-model ergonomics in `exec`:
       - When `modelProfile == "small"`, automatically strips double-wrapped ```` ```python ```` / ```` ``` ```` markdown fences before execution.
       - When `modelProfile == "small"`, detects unawaited coroutine return values, executes them automatically on the event loop, and appends a 1-line `await` hint.
       - Output truncation & spillover: `3,000`-char stdout cap for `"small"` vs `4,000`-char cap for `"frontier"`; when truncated, saves full stdout into `_last_out` in user globals and returns 60% head + 40% tail with a slicing hint referencing `_last_out`.
   - `python/harsi_kernel/rpc_client.py`:
     - Thread-bridged sync and async `execute_tool(name, args)` client using `concurrent.futures.Future` so synchronous calls (`fs.read(...)`) and `await`able calls (`await refine.run(...)`) both work safely from IPython cells without deadlocking the socket I/O thread.
   - `python/harsi_kernel/validators.py`:
     - Client-side Pydantic/schema validation for namespace calls raising compact `ToolArgumentError` formatted with the exact function signature, concrete validation issue, and a 1-line usage example (and formatted cleanly in `exec` output without noisy internal Python stack frames).
   - `python/harsi_kernel/snapshot.py`:
     - Turn-boundary `cloudpickle` + zstd serialization/deserialization of user-defined globals (skipping modules, namespaces, sockets, and unpicklable handles; enforcing `<= 8 MiB` per variable and `<= 32 MiB` total snapshot cap, recording skipped/oversized variable names in metadata).
     - Compaction GC (`gc`): tracks cell access recency of user variables; spills variables `> 256 KiB` unused for `>= 5` cells to `<spillDir>/` (default `$TMPDIR/harsi-spill/`) and replaces them with a lightweight reference / restores metadata so memory stays bounded.
   - `python/harsi_kernel/namespaces/`:
     - All 11 typed namespaces respecting host-configured `allowedNamespaces`:
       - `fs`: `read`, `write`, `edit`, `glob`, `grep`, `ls`
       - `sh`: `run(cmd, cwd=None, timeout=120.0, check=False) -> ShellResult`
       - `mem`: `current_project`, `search`, `timeline`, `get`, `save`, `summary`
       - `wf`: `run`, `status`, `review_loop`, `agent`, `parallel`, `pipeline`, `with_worktree`, `checkpoint` (returns non-blocking `WorkflowHandle(run_id, status="running")`, exposes `_wf_results` dict in globals)
       - `roles`: `list`, `inspect`, `use`
       - `subagents`: `run`, `list`, `inspect`, `steer`, `stop`, `retry`
       - `harness`: `list`, `get`, `upsert_prompt_note`, `upsert_skill`, `delete`
       - `refine`: `await run(obs)`, `await status()`, `rollback(snap_id)`
       - `tools`: `list(ns=None)`, `describe(qualified_name)` (reads Tier-1-editable <=8-line cards from `<piHome>/harness/tools/guidance/<ns>.json`)
       - `compact`: `await run(instructions=None)`, `await status()`
       - `goal`: `status`, `checkpoint(note)`, `complete(summary)`
     - Disallowed namespaces or tools raise a clear permission error and never invoke blocked host tools.

2. **Host REPL Package (`packages/repl/`, `@harsi/repl`)**
   - **Underlying Host Tools (`ExtendedCodingTools`, `callers: ["tools"]`):**
     - `read` (`replay: "safe"`): line-ranged text or `ImageContent` read via `ExecutionEnv`, guarded by `guardToolPath()`.
     - `write` (`replay: "unsafe"`): serialized per `env.id + resolvedPath`, guarded by `guardToolPath()` + `scanContent()`.
     - `edit` (`replay: "unsafe"`): exact substring replacement returning `{ path, replacements, unifiedDiff }`, serialized per `env.id + resolvedPath`, guarded by `guardToolPath()` + `scanContent()`.
     - `bash` (`replay: "unsafe"`): guarded by `guardToolCommand()`, returns `{ output, truncated, fullOutputPath?, exitCode }`.
     - `glob` / `find` (`replay: "safe"`): uses `env.listFiles()` if implemented, otherwise `rg --files` (no shell, `execFile`) with clean fallback, capped at `5,000` entries.
     - `grep` (`replay: "safe"`): `rg --json --max-count 200` via `execFile` (no shell).
     - `ls` (`replay: "safe"`): pages `env.openDirReader(path)` (or dir listing within workspace).
     - All coding tools respect role/read-only ceilings and never expose `~/.pi/credentials/`.
   - **Sandboxed Python Supervisor (`packages/repl/src/supervisor.ts`):**
     - Manages per-conversation Python worker lifecycle and Unix socket server at `<piHome>/run/repl-<convId>.sock` (`0600`).
     - Generates 32-byte CSPRNG `sessionToken`, writes it over stdin to the child, and enforces HMAC-SHA256 mutual handshake on the socket before any RPC frame is processed.
     - Launches the Python worker inside the OS sandbox via `@harsi/guardrails` (`buildBwrapArgs` on Linux, `buildSeatbeltProfile` on macOS, opt-in `noSandbox` fallback), binding the venv/package read-only, workspace read-only or read-write per role, and only the conversation Unix socket (denying `~/.pi/credentials/`).
     - Enforces `timeoutMs` (default `120,000 ms`, max `600,000 ms`) with `interrupt` RPC and hard kill fallback.
     - Turn-boundary snapshot store under `<piHome>/sessions/snapshots/<convId>/`: persists snapshots keyed by `entryId` / sequence, enforces retention of newest `20` snapshots + pinned fork/SIM snapshots, supports `restoreNearest(targetEntryId)` for `conversation.fork(entryId)`.
     - Crash / `SIGKILL` recovery: if the Python worker dies unexpectedly (e.g., `SIGKILL`), supervisor respawns a fresh sandboxed worker, authenticates via new `sessionToken`, automatically restores the latest turn-boundary snapshot, and executes subsequent cells seamlessly.
   - **`repl_exec` Tool & `ReplExtension` (`packages/repl/src/repl-extension.ts`):**
     - Registers `repl_exec` (`callers: ["model"]`, `replay: "unsafe"`, input `{ code: string, timeoutMs?: number }`) as the sole model-facing tool (`modelTools: [replExecTool]`).
     - Registers `ExtendedCodingTools` with `callers: ["tools"]` and routes worker `tool_call` RPC requests through Pi Durable `api.executeTool(...)` (or the host tool executor bound to the conversation's `ExecutionEnv` and guardrails).
     - Hooks turn boundaries to trigger async turn-boundary snapshots and wire `conversation.fork(entryId)` snapshot restoration.
     - Exposes helper to create/install `harsi_kernel` into `<piHome>/venv` (reused by tests and `harsi doctor --fix`).
   - **Small-Model Ergonomics & Cache-Stable Prompt Assembly (`packages/repl/src/model-profile.ts`, `packages/repl/src/prompt-assembly.ts`, `packages/repl/src/guidance.ts`):**
     - `resolveModelProfile(model, manifest)`: determines `"small"` vs `"frontier"` from `manifest.json` globs or model metadata (`contextWindow <= 65536`, `!reasoning` + `<= 32B`, or low-cost open weights).
     - Deterministic 8-section prompt assembly via Pi Durable `section()` providers in exact Section 4.1 order:
       1. `core` (`prompt/core.md`, `tag: false`)
       2. `repl-primer` (`<repl-primer>`, ~450-token 4-idiom primer for `"small"` vs ~150-token card for `"frontier"`, scoped to active namespaces)
       3. `memory-policy` (`<memory-policy>`, `memory/policy.md`)
       4. `standing-instructions` (`<standing-instructions>`, `guardrails/STANDING.md`)
       5. `role` (`<role>`, resolved Markdown role body)
       6. `prompt-addenda` (`<harness-notes>`, from `RsiSessionHarnessDoc`, turn-boundary stable)
       7. `goal-state` (`<active-goal>`, omitted when no active goal)
       8. `instructions` (`<instructions>`, per-conversation string)
     - Zero wall-clock timestamps, random IDs, or per-turn counters inside any `section()` output.
     - `previewContext(...)` returning typed `ContextPreview` (matching `packages/core/src/host-client.ts`): ordered sections, per-section estimated token counts, total tokens, and `cacheBoundaryIndex`.
     - Seed default Tier-1 tool guidance cards under `<piHome>/harness/tools/guidance/<ns>.json` (<= 8 lines per function) during bootstrap/initialization so `tools.describe("ns.fn")` works out of the box.

3. **Workspace & Doctor Integration**
   - Add `packages/repl` to root `package.json` workspaces, build, `typecheck` (including `packages/repl/tsconfig.test.json`), and `test` scripts.
   - Update `packages/cli/src/doctor.ts` venv check / `--fix` so it verifies (and with `--fix` installs) `harsi_kernel` into `<piHome>/venv` cleanly using `uv` (or `python3 -m venv` + `pip` fallback) and computes/verifies the kernel package hash.
   - Keep ALL direct imports of `@earendil-works/pi-durable` and `@earendil-works/pi-ai` strictly inside `packages/core/src/adapters/` (zero exceptions; `adapter-isolation.test.ts` must continue passing).

## Non-Goals (Deferred to Later Phases)

- Full role YAML frontmatter selector engine & `/skill:` composition (Phase 3 — `packages/repl` accepts `allowedNamespaces` and `readOnly` / role body strings as inputs).
- Full SQLite `wf_steps` durable workflow engine & `reviewLoop` (Phase 3 — `wf.*` namespace stubs non-blocking `WorkflowHandle` RPC wiring).
- Engram HTTP / FTS5 / Hermes memory backend (Phase 4 — `mem.*` namespace wires through host RPC).
- `refine.run()` / `rsiOptimize` / SIM / canary rollback (Phase 5 — `refine.*` and `harness.*` namespaces wire through host RPC).

## Acceptance Criteria

1. `python/harsi_kernel` installs cleanly into an isolated `<piHome>/venv` on Python `>= 3.12` (including Python 3.14 via `uv`), exposes `worker.py`, `rpc_client.py`, `validators.py`, `snapshot.py`, and all 11 typed namespaces (`fs`, `sh`, `mem`, `wf`, `roles`, `subagents`, `harness`, `refine`, `tools`, `compact`, `goal`), and communicates over a 4-byte length-prefixed JSON-RPC 2.0 Unix socket (`0600`) authenticated with a stdin-delivered 32-byte CSPRNG `sessionToken` + HMAC-SHA256 handshake (rejecting unauthenticated or bad-HMAC clients).
2. `packages/repl` implements `ExtendedCodingTools` (`read`, `write`, `edit`, `bash`, `glob`/`find`, `grep`, `ls`) with `callers: ["tools"]`, per-path write/edit serialization, `scanContent()` + `guardToolPath()`/`guardToolCommand()` enforcement, and no shell spawning for `glob`/`grep`; `repl_exec` is registered as the sole model-facing tool (`callers: ["model"]`, `modelTools: [replExecTool]`) invoking host tools via `api.executeTool()`.
3. The Python REPL worker runs inside the real OS sandbox (`bwrap` on Linux via `@harsi/guardrails`) with Unix-socket IPC working across the sandbox boundary; a live red-team test proves Python code executed via `repl_exec` (`open(...)`, `os.listdir(...)`, `subprocess`) cannot read `<piHome>/credentials/auth.json` and cannot write to a read-only workspace mount.
4. A 50-turn stateful REPL integration test runs 50 sequential turns through the sandboxed `repl_exec` supervisor + Pi Durable `Harness`, kills the Python worker mid-run with `SIGKILL`, and verifies automatic worker respawn, turn-boundary snapshot restoration of user variables, and uninterrupted completion of all 50 turns.
5. Turn-boundary snapshots (`cloudpickle` + zstd, `<= 8 MiB`/var, `<= 32 MiB` total, newest `20` + pinned retention) integrate with Pi Durable `conversation.fork(entryId)`: a fork test mutates REPL state across turns A -> B -> C, forks from entry A, and proves the forked conversation restores REPL state as of entry A without leaking mutations from B or C; compaction GC spills a `> 256 KiB` variable unused for `>= 5` cells to `<spillDir>/`.
6. Small-model ergonomics are implemented and verified: `resolveModelProfile()` classifies `"small"` vs `"frontier"`; `"small"` profile strips double-wrapped ```` ```python ```` fences, auto-executes unawaited coroutines with a 1-line `await` hint, and caps stdout at `3,000` chars (`4,000` for `"frontier"`) while saving full stdout to `_last_out` with a 60% head + 40% tail slicing hint; `validators.py` returns compact `ToolArgumentError` (signature + 1-line example, no noisy internal traceback); `tools.describe("ns.fn")` reads Tier-1 guidance cards (`<= 8` lines) from `<piHome>/harness/tools/guidance/<ns>.json`.
7. Cache-stable 8-section prompt assembly produces all 8 sections in exact Section 4.1 order (`core`, `repl-primer`, `memory-policy`, `standing-instructions`, `role`, `prompt-addenda`, `goal-state` when active, `instructions`) and implements `previewContext()`; a 10-turn Pi Durable `fauxProvider` integration test asserts byte-identical system prompt prefix across all 10 turns (100% prompt-cache stability, zero timestamps or per-turn counters).
8. `harsi doctor --fix` sets up/verifies `<piHome>/venv` with `harsi_kernel`, all direct `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports remain strictly inside `packages/core/src/adapters/` (verified by `adapter-isolation.test.ts`), and `npm ci && npm run typecheck && npm test` passes with zero errors across all packages (`core`, `guardrails`, `providers`, `repl`, `cli`).
