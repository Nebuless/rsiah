# `harsi` — Code Mode Efficiency & Minimal-Harness Upgrades Specification

**Version:** 1.0.0  
**Date:** December 7, 2026  
**Source:** Philipp Schmid (Google DeepMind), *"I deleted 90% of my harness (And It Got Better)"* (AI Engineer, 2026-12-07)  
**Target Branch:** `main` (delivered as 6 atomic PRs via SpecLoop: `bili-codex/gpt-6.1-terra` `high` implementer, `bili-agy/gemini-4-neon` `medium` reviewer)

---

## 1. Motivation & Design Invariants

Empirical evaluation across ~350 coding, knowledge-work, and terminal tasks demonstrates that:
1. **Accuracy hides harness friction:** Multiple harnesses achieve similar pass rates while differing by **~2× in cost** and **up to 3× in token consumption**, because stronger models work around clunky harnesses by spending extra turns.
2. **Code Mode wins when models can batch:** Stronger models batch **2.2–3.7 operations per turn** in a single script, achieving higher prompt-cache hit rates and lower latency.
3. **Harnesses must shrink as models improve:** Prompt rules and scaffolding added for weaker models become dead weight on frontier models and must be actively measured, ablated, and pruned.

### Non-Negotiable Invariants (Preserved Across All 6 Slices)
- **Adapter Isolation:** All imports from `@earendil-works/pi-durable` and `@earendil-works/pi-ai` stay inside `packages/core/src/adapters/`.
- **Single-Tool / Sandbox Security:** Every new capability routed through `harsi_kernel` MUST pass through host `api.executeTool()` / `guardToolPath()` / `guardToolCommand()` / `scanContent()` and respect role ceilings (`packages/roles/src/selectors.ts`) and Tier-3 immutability (`~/.pi/credentials/`, `prompt/core.md`, `guardrails/**`).
- **Prompt-Cache Determinism:** No wall-clock timestamps or per-turn counters in prompt `section()` outputs.
- **Zero Regressions:** `npm run build && npm run typecheck && npm test` must pass 100% on every PR, including `tsconfig.test.json` for every package.

---

## 2. Atomic Vertical Slices

### Slice 1 (`HARS-10`): Multimodal `media.view(path)` Attachment Support in `repl_exec`
**Goal:** Allow the model inside `repl_exec` to inspect images/screenshots without dumping binary bytes into stdout, returning native Pi Durable `ImageContent` blocks alongside the REPL text result.

**Requirements:**
1. **Python namespace (`python/harsi_kernel/namespaces/media.py`):**
   - Expose `media.view(path: str, max_bytes: int | None = None) -> dict` in `harsi_kernel` (exported in `namespaces/__init__.py` and registered in `worker.py` globals when `"media"` is permitted).
   - Validate arguments via `validators.py` (`ToolArgumentError` on non-string/empty path).
   - Route through RPC `media.view` to host.
2. **Host tool & guardrails (`packages/repl/src/repl-extension.ts`, `packages/roles/src/selectors.ts`):**
   - Map `"media.view"` to host handler that enforces `guardToolPath()` (blocking `~/.pi/credentials/`, `~/.ssh/`, `~/.aws/`, path traversal) and read-only role compatibility (`"media"` included in default read-safe namespaces alongside `"fs"` / `"tools"`).
   - Support PNG, JPEG, WebP, GIF (detect by magic bytes + extension; reject non-image/binary/oversized files cleanly with a descriptive error; default `maxBytes = 8 * 1024 * 1024`).
   - Collect `ImageContent` attachments (`{ type: "image", data: base64, mimeType }`) requested during a `repl_exec` cell and return them in the `repl_exec` tool result's `content` array after the text output block, capped at `4` images per cell (with a clear truncation note if more are requested).
   - Provide tool guidance card `media.json` via `seedToolGuidance()` so `tools.describe("media.view")` works.
3. **Verification:**
   - Unit + integration tests in `packages/repl/test/` proving:
     - Calling `media.view("sample.png")` inside `repl_exec` returns both the text summary and a valid `ImageContent` block (`mimeType: "image/png"`, valid base64).
     - Calling `media.view()` on `~/.pi/credentials/auth.json` or a non-image file is rejected cleanly without leaking bytes.
     - Read-only `scout` role can call `media.view()` inside workspace while still blocked from writes/credentials.

---

### Slice 2 (`HARS-11`): Foreground-to-Background Auto-Promotion (`background_after_ms`) in `sh.run()`
**Goal:** Eliminate upfront guessing between foreground `sh.run()` and background `sh.spawn_bg()` by letting `sh.run(cmd, ..., background_after_ms=...)` run in the foreground up to the threshold and—if still running—automatically detach to a background process returning `{ status: "running", backgrounded: True, pid, log_path, stdout, stderr }`.

**Requirements:**
1. **Host implementation (`packages/repl/src/extended-coding-tools.ts`, `packages/repl/src/repl-extension.ts`):**
   - Extend `bash` / `sh.run` host execution to accept optional `backgroundAfterMs?: number` (validated: positive finite integer `>= 100` and `<= 600_000`, strictly `<= timeoutMs` when both provided).
   - Reuse `HARS-1`'s secure `0700` background log directory and `O_NOFOLLOW | O_NONBLOCK` regular-file log-handle creation.
   - If the command exits before `backgroundAfterMs`, return normal completed result (`exitCode`, `output`, `backgrounded: false`) and clean up the temporary log handle.
   - If the command is still running at `backgroundAfterMs`, detach cleanly (keep child process alive streaming stdout/stderr to `logPath`), capture any partial output emitted so far, and resolve immediately with `{ status: "running", backgrounded: true, pid, logPath, output }`.
   - Enforce `guardToolCommand()` and read-only role restrictions identically to `sh.run` / `sh.spawn_bg`.
2. **Python namespace (`python/harsi_kernel/namespaces/sh.py`, `validators.py`, `guidance.ts`):**
   - Add `background_after_ms: int | None = None` to `sh.run(...)` and expose `.backgrounded: bool`, `.pid: int | None`, `.log_path: str | None` on `ShellResult` (backwards-compatible with existing `.stdout`, `.stderr`, `.exit_code`, `.ok`).
   - Update `tools/guidance/sh.json` and `<repl-primer>` to document `background_after_ms`.
3. **Verification:**
   - Tests proving fast command (`echo hi` with `background_after_ms=5000`) completes inline with `backgrounded=False` and `exit_code=0`.
   - Tests proving long-running command (`sleep 30` / mini HTTP server with `background_after_ms=300`) detaches promptly (~300–600ms), returns `backgrounded=True`, valid live `pid`, readable `log_path` receiving subsequent output, and cleans up the spawned process in `finally`.
   - Guardrail test proving blocked commands are still rejected before spawn.

---

### Slice 3 (`HARS-12`): Human-Readable `description` Parameter on `repl_exec` & `ReplCard` Header
**Goal:** Allow the model to pass a concise `description` string on every `repl_exec` call so the TUI's collapsed `ReplCard` displays *what the agent is doing* (e.g. `Run unit tests and inspect diff`) instead of raw truncated Python code.

**Requirements:**
1. **Tool schema (`packages/repl/src/repl-extension.ts`):**
   - Add optional `description?: string` to `repl_exec` parameter schema (`opt(str())`).
   - Sanitize/trim `description` (collapse newlines to spaces, cap at `140` chars) and include it in tool execution metadata/details where convenient without breaking existing result shape.
   - Mention the optional `description` parameter in `<repl-primer>` (concise 1-line note, cache-stable).
2. **TUI rendering (`packages/cli/src/components/repl-card.ts`, `packages/cli/src/components/transcript.ts`):**
   - Add `description?: string` to `ReplCardData` and extract `args.description` automatically in `buildReplCardData()` / transcript hydration when present.
   - In collapsed `ReplCard` header, prefer `summaryOverride ?? description` over raw line-1 Python snippet (while preserving `cell #`, status icon, nested tool summary badge, and duration).
   - Expanding to `python` mode (`e`) still shows the full Python source code cleanly.
3. **Verification:**
   - Unit tests in `packages/repl/test/` verifying `repl_exec` accepts optional `description` (and still works identically when omitted).
   - Unit/PTY tests in `packages/cli/test/` verifying `ReplCard` renders `description` in collapsed mode, falls back to code snippet when `description` is absent, and shows full code in `python` mode.

---

### Slice 4 (`HARS-13`): Token Efficiency, Cache Hit Rate, `ops_per_cell` & Ablation Mode in `eval:rsi`
**Goal:** Upgrade `npm run eval:rsi` (`packages/rsi/src/eval-runner.ts`, `eval-cli.ts`) and `SimRecord` (`packages/rsi/src/sim-store.ts`) so harness evaluations measure **efficiency**, not just accuracy.

**Requirements:**
1. **Efficiency Metrics (`packages/rsi/src/eval-runner.ts`, `packages/rsi/src/sim-store.ts`):**
   - Extend `EvalMetrics` / `EvalRunResult` and optional `SimRecord.metrics` fields with:
     - `inputTokens: number`, `outputTokens: number`, `cachedInputTokens: number`, `tokensPerTask: number`
     - `cacheHitRate: number` (`cachedInputTokens / Math.max(1, inputTokens)`, clamped `[0, 1]`)
     - `opsPerCell: number` (average host RPC/tool calls batched per `repl_exec` cell)
     - `usdPerTask: number`
   - Compute explicit deltas between baseline and evolved runs: `deltaTokensPerTask`, `deltaCacheHitRate`, `deltaOpsPerCell`, `deltaUsdPerTask` (alongside existing `deltaGatePass`, `deltaReplErrorRate`, `deltaTurnsRatio`, `deltaCostRatio`, `deltaScore`).
2. **Ablation Mode (`--ablate` in `packages/rsi/src/eval-cli.ts` & `eval-runner.ts`):**
   - Add `--ablate` flag (and `ablate?: boolean` option in `runRsiEval()`) that runs a **stripped-harness arm** (minimal primer / zero extra prompt notes / zero evolved skills) alongside baseline and evolved arms, reporting whether each evolved artifact actually improved `deltaScore` and `tokensPerTask` vs the minimal arm (`earnsItsTokens: boolean` per arm/artifact).
   - Print a clean human-readable efficiency table (and structured JSON when `--json` is set) including `tokens/task`, `cache hit %`, `ops/cell`, and `$/task`.
3. **Verification:**
   - Deterministic `--faux` tests in `packages/rsi/test/eval-runner.test.ts` verifying all new metrics, deltas, JSON schema, and `--ablate` arm execution.
   - `npm run eval:rsi -- --faux --ablate --json` exits 0 and emits valid JSON with all efficiency fields populated.

---

### Slice 5 (`HARS-14`): Prompt & Guidance Pruning / Deletion Lever in `rsiOptimize`
**Goal:** Enable `rsiOptimize` (`packages/rsi/src/rsi-optimize.ts`, `packages/rsi/src/fast-loop.ts`) to actively **delete or shrink** obsolete Tier-1 prompt notes and tool guidance cards when a stronger model no longer needs them.

**Requirements:**
1. **Pruning Proposal Type (`packages/rsi/src/rsi-optimize.ts`, `packages/rsi/src/sim-store.ts`):**
   - Support `"prune"` / `"delete"` candidate operations in `rsiOptimize` targeting Tier-1 writable surfaces only (`prompt/addenda/**`, `tools/guidance/**`, session Tier-1 overlay notes) — strictly respecting `classifyHarnessDiff()` so Tier-3 files (`prompt/core.md`, `guardrails/**`, `~/.pi/credentials/**`) can NEVER be pruned.
   - Add a `proposePruningCandidates()` helper (callable inside `rsiOptimize` when `enablePruning: true`, default `true`) that identifies redundant, oversized, or zero-impact Tier-1 notes/guidance cards and proposes deleting or compressing them.
2. **Efficiency-Aware Promotion Gate:**
   - A pruning candidate passes `compose_and_gate` when:
     - Regression pass rate is **100% preserved** (`deltaGatePass >= 0`),
     - Tier-3 digests remain intact and `scanContent()` passes, AND
     - Either composite $\Delta S > 0$ **or** (`deltaGatePass >= 0` AND `deltaReplErrorRate <= 0` AND `tokensPerTask` / `promptTokens` strictly decreases by `>= minTokenSavingsRatio`, default `0.03`).
   - Record pruning attempts (promoted, rejected, reverted) in `SimRecord` (`sim/sim-log.jsonl`) with `operationKind: "prune"` and before/after token counts.
3. **Verification:**
   - Unit + E2E tests in `packages/rsi/test/` proving:
     - Bloated/redundant Tier-1 note is proposed for deletion, passes regression + token-reduction gate, commits cleanly, and logs a `SimRecord` with `operationKind: "prune"`.
     - Deleting a load-bearing note that hurts regression pass rate is rejected and logged to SIM.
     - Attempting to prune a Tier-3 file (`prompt/core.md` or `guardrails/STANDING.md`) is hard-rejected by `classifyHarnessDiff()`.

---

### Slice 6 (`HARS-15`): MCP-in-Code-Mode (`mcp.<server>.<tool>()` Namespace in `harsi_kernel`)
**Goal:** Expose configured MCP servers as a typed `mcp.<server>.<tool>(**kwargs)` Python namespace inside `harsi_kernel` rather than bloating `modelTools`, routing every call through the host security proxy with structured JSON outputs.

**Requirements:**
1. **MCP Registry & Host Bridge (`packages/repl/src/mcp-bridge.ts`, `packages/repl/src/repl-extension.ts`, `packages/core/src/manifest.ts`):**
   - Define `McpServerConfig` and `McpToolAdapter` / `McpBridge` interface supporting pluggable transports (stdio JSON-RPC or in-memory/mock transport for deterministic tests) and optional `mcpServers` config in `HarnessManifest` / `ReplExtensionOptions`.
   - Route `mcp.list_servers()`, `mcp.list_tools(server?)`, `mcp.describe(server, tool)`, and `mcp.call(server, tool, args)` through host RPC (`api.executeTool()`).
   - Enforce security on every call:
     - Role ceiling check (`"mcp"` namespace gating in `packages/roles/src/selectors.ts` — read-only roles can only invoke tools explicitly annotated `readOnly: true`, or are denied if `"mcp"` is not in `allowedNamespaces`).
     - Run `scanContent()` on all MCP responses (structured JSON + text) before returning to the Python kernel so prompt-injection or leaked secrets from external MCP servers are blocked/redacted!
     - Enforce per-call timeout (`default 30_000 ms`) and response size cap (`<= 512 KiB`).
2. **Python namespace (`python/harsi_kernel/namespaces/mcp.py`, `namespaces/__init__.py`, `worker.py`, `guidance.ts`):**
   - Provide both explicit helpers (`mcp.list_servers()`, `mcp.list_tools(server)`, `mcp.call(server, tool, **kwargs)`) AND ergonomic dynamic attribute access (`mcp.<server>.<tool>(**kwargs)`) returning parsed structured Python dicts/lists so the model can chain multiple MCP calls in a single `repl_exec` cell!
   - Add `mcp.json` tool guidance card via `seedToolGuidance()`.
3. **Verification:**
   - Tests in `packages/repl/test/` using a deterministic local/in-memory MCP server proving:
     - Model calls `mcp.demo.search(query="harsi")` and `mcp.demo.fetch(id=...)` in a **single** `repl_exec` cell and receives structured Python dicts.
     - Read-only role is blocked from calling non-`readOnly` MCP tools.
     - `scanContent()` blocks an MCP response containing a fake secret or prompt-injection payload.
     - `tools.describe("mcp.call")` returns valid guidance.

---

## 3. Execution Plan (SpecLoop + ezxboard)
- **Wave 1 (Parallel, 3 isolated worktrees):**
  - `HARS-10` (Slice 1: `media.view`)
  - `HARS-11` (Slice 2: `sh.run` `background_after_ms`)
  - `HARS-12` (Slice 3: `repl_exec` `description` + `ReplCard`)
- **Wave 2 (Parallel, 3 isolated worktrees):**
  - `HARS-13` (Slice 4: `eval:rsi` efficiency + `--ablate`)
  - `HARS-14` (Slice 5: `rsiOptimize` pruning lever — depends on `HARS-13` metrics if needed, or cleanly decoupled via shared `EvalMetrics`)
  - `HARS-15` (Slice 6: MCP-in-Code-Mode `mcp.*`)
- **Per-Ticket Loop:** `bili-codex/gpt-6.1-terra` (`high`) implements in isolated worktree (`ezxb/<KEY>-<slug>`) -> pushes branch & opens GitHub PR -> `bili-agy/gemini-4-neon` (`medium`) reviews PR against spec -> fix/re-review until ACCEPT -> merge PR into `main` -> mark ticket `done`.
