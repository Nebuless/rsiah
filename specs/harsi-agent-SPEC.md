# `harsi` — Agent Runtime, Harness & RSI Specification (`harsi-agent-SPEC.md`)

**Version:** 1.0.0 (Split from `harsi-SPEC.md` v1.3.0)  
**Companion Spec:** `harsi-tui-SPEC.md` (Decoupled `@earendil-works/pi-tui` Frontend)  
**Date:** December 6, 2026  
**Target Runtime:** Node.js `>= 22.19.0` + Python `>= 3.12` (Zero external agent/workflow CLIs required)  
**Core Dependencies (Lock exact versions in Phase 0):** [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable), [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai), [`@earendil-works/chord`](https://github.com/earendil-works/pi), [`@earendil-works/pi-schema`](https://github.com/earendil-works/pi), [`@earendil-works/pi-telemetry`](https://github.com/earendil-works/pi)

---

## 1. Purpose, Scope & Architectural Invariants

This specification defines the **headless agent runtime, execution harness, provider/OAuth layer, workflow & role engine, memory stack, and dual-speed recursive self-improvement (RSI) loop** for `harsi`. All terminal rendering, overlays, menus, themes, and autocomplete live in the companion `harsi-tui-SPEC.md` and communicate with this runtime strictly through the typed **Host-to-TUI Contract** (Section 10).

### 1.1 v1.0 Core vs. v1.1 Optional Add-Ons
- **v1.0 Core:** Pi Durable runtime behind thin host adapters, baseline OAuth + `better-custom-bridge`, OS-sandboxed persistent Python REPL (`repl_exec`) with small-model ergonomics, single-runtime Python/TS deterministic workflow engine (`wf_steps` journal, **no QuickJS**), native Markdown roles, Engram hot memory (with embedded SQLite FTS5 Day-1 fallback) + Hermes live capture, dual-speed RSI (`refine.run()` + `rsiOptimize` + `SIM`) with scoped cross-session canary rollback, `harsi doctor`, and `harsi replay`.
- **v1.1 Optional Add-Ons (hooks stubbed in v1.0):** Async **Cognee** cold knowledge-graph worker (consumes `cognee_outbox`) and **A2A 1.0 HTTP/SSE** multi-client server.

### 1.2 Seven-Layer Backend Mapping

| Layer | Upstream Reference | Concrete Role in `harsi` Agent Runtime |
| :--- | :--- | :--- |
| **Runtime & Checkpointing** | [Pi Durable (`@earendil-works/pi-durable`)](https://www.npmjs.com/package/@earendil-works/pi-durable) | Atomic SQLite commits, immutable transcripts, rewindable `Document` state, live `Registry`, `conversation.fork()`, nested `api.executeTool()`, pluggable `ExecutionEnv`, durable `Task` + `Signal` state machines |
| **Models, OAuth & Custom Providers** | [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) + [`better-custom`](https://pi.dev/packages/better-custom-provider?name=extension+manager) | Unified `Models` registry combining built-in OAuth/API-key providers (`CredentialStore` locked refresh) with `better-custom` (`custom.<id>` namespace, `models.dev` background sync, endpoint `/models` discovery) |
| **Deterministic Workflows & Roles** | [`pi-extensible-workflows`](https://github.com/vekexasia/pi-extensible-workflows) + [`@piewf/pi-ext-roles`](https://pi.dev/packages/@piewf/pi-ext-roles?name=dracond) | Native Pi Durable `WorkflowTask` with SQLite `wf_steps` journal (`parallel`, `pipeline`, `withWorktree`, `checkpoint`, `defineWorkflowFunction`, `workflow_result` schema validation, budgets) + Markdown role profiles (`['!*', ...]` capability algebra) |
| **Programmatic REPL & Online Refinement** | [Prime Agent (`PrimeIntellect-ai/prime-agent`)](https://github.com/PrimeIntellect-ai/prime-agent) | OS-sandboxed persistent IPython worker as the sole model-facing tool (`modelTools: [repl_exec]`), typed Python namespaces calling `api.executeTool()`, session-local `harness` CRUD, two-phase non-blocking `refine.run()`, `/goal` + `/autonomous` gates |
| **Deep Harness Evolution** | [Harness² (`arXiv:2610.14224`)](https://github.com/google-research/harness2) | 8 declarative Git-versioned harness levers + parallel/sequential contrastive *Propose–Probe–Compose* promotion (`rsiOptimize` workflow function) |
| **Optimizer Memory** | [SIM (`arXiv:2611.18856`)](https://arxiv.org/abs/2611.18856) | Optimizer-isolated `sim/sim-log.jsonl` grouping every candidate edit (promoted, rejected, reverted) by `root_cause_id` with rationale, predicted vs. observed outcomes, and provenance |
| **Memory & Safety** | [Engram (`>= 3.7.2`)](https://github.com/Gentleman-Programming/engram) + [`pi-hermes-memory`](https://github.com/chandra447/pi-hermes-memory) | Authoritative local SQLite + FTS5 recall (with embedded FTS5 fallback), `scanContent()` secret/injection scanner, immutable `STANDING.md`, inline correction capture, pre-compaction flush, duplicate-guarded `SKILL.md` synthesis |

### 1.3 Non-Negotiable Backend Invariants
1. **Single Model Tool + OS-Sandboxed Python Worker:** Conversations expose `modelTools: [replExecTool]` (`callers: ["model"]`) and keep underlying primitives in `tools` (`callers: ["tools"]`). Python namespaces invoke host tools via `api.executeTool()`, **and** `worker.py` runs inside an OS sandbox (`sandbox-exec` / `bwrap` / Docker) so raw Python (`os`, `open`, `subprocess`) cannot bypass `beforeTool` guards, read `~/.pi/credentials/`, or violate read-only role ceilings.
2. **Turn-Boundary Durability (No Mid-Cell Frame Pickling):** Long-running workflows and human checkpoints are strictly **non-blocking** from inside `repl_exec` (returning `WorkflowHandle` immediately and waking the conversation on a *new turn* upon settlement). Kernel snapshots only serialize clean top-level variables at turn boundaries.
3. **Fail-Closed Tier 3 Immutability:** `~/.pi/credentials/`, `prompt/core.md`, `guardrails/STANDING.md`, `guardrails/tool-guards.ts`, and RSI gate evaluators are outside the optimizer's writable surface; SHA-256 digests are pinned at boot and re-verified before every promotion or reload.
4. **Prompt-Cache Determinism:** All `section()` providers are deterministic functions of committed `Document` state and static harness files—no wall-clock timestamps or per-turn counters inside `section()` outputs.
5. **Adapter Isolation:** All imports from experimental `@earendil-works/pi-durable` and `@earendil-works/pi-ai` are isolated inside `packages/core/src/adapters/`.
6. **Strict SIM Isolation:** Task-solving conversations and worker roles cannot read or write `~/.pi/harness/sim/`. Only `rsiOptimize` receives host-internal access.

---

## 2. Backend Monorepo Layout & Host Bootstrap

```text
harsi/
├── python/
│   └── harsi_kernel/                 # Embedded Python >=3.12 package installed in ~/.pi/venv
│       ├── pyproject.toml            # ipython>=8.29, cloudpickle>=3.1, pydantic>=2.10, zstandard
│       ├── worker.py                 # Unix-socket JSON-RPC 2.0 IPython kernel daemon
│       ├── rpc_client.py             # Sync/async thread-bridged executeTool() client
│       ├── validators.py             # Self-correcting schema validators & ToolArgumentError
│       ├── snapshot.py               # Turn-boundary cloudpickle variable snapshot & GC
│       └── namespaces/               # fs, sh, mem, wf, roles, subagents, harness, refine, tools, compact, goal
└── packages/
    ├── core/                         # Bootstrap, Manifest loader, Tier-3 Hash Pin, Document defs,
    │   └── src/adapters/             # Thin wrappers isolating @earendil-works/pi-durable & pi-ai
    ├── providers/                    # FileCredentialStore, FileModelsStore, better-custom-bridge
    ├── guardrails/                   # scanContent(), path/command blocks, STANDING.md, OS sandbox profiles
    ├── repl/                         # repl_exec defineTool, sandboxed Python supervisor, glob/grep/ls/find
    ├── roles/                        # Markdown frontmatter parser, ['!*', ...] selector algebra
    ├── workflows/                    # WorkflowTask, SQLite wf_steps journal, Python/TS runner, starters
    ├── memory/                       # Engram adapter + embedded FTS5 fallback, Hermes capture, cognee_outbox
    └── rsi/                          # Fast-loop refine.run(), rsiOptimize workflow, SIM store, canary monitor
```

### Host Startup Sequence
1. **Filesystem & Git Seed:** Ensure `~/.pi/credentials/` (`0700`), `~/.pi/run/` (`0700`), and `~/.pi/harness/` exist; initialize Git repo and tag `v1.0.0-seed` if absent.
2. **Tier 3 Digest Pinning:** Compute and `Object.freeze()` SHA-256 digests for `prompt/core.md`, `guardrails/STANDING.md`, and `guardrails/tool-guards.ts`.
3. **Python Venv & OS Sandbox Probe:** Verify `~/.pi/venv/bin/python` (`>= 3.12`) + `harsi_kernel` hash; detect OS sandbox (`sandbox-exec` / `bwrap` / Docker) and run credential-denial self-test.
4. **Models & Auth:** Initialize `FileCredentialStore("~/.pi/credentials/auth.json")` (`proper-lockfile` mutex), baseline OAuth providers, and `better-custom-bridge` (`custom-providers.json` + background `models.dev` sync).
5. **Storage, Live Watcher & Registry:** Open SQLite DB (`~/.pi/sessions/<workspace-hash>.sqlite`), initialize `wf_runs`, `wf_steps`, `cognee_outbox`, `local_fts_fallback`, start debounced (`200 ms`) file watcher on `~/.pi/harness/`, and install extensions in precedence order: `ExtendedCodingTools` -> `SafetyGuardrails` -> `ReplExtension` -> `MemoryExtension` -> `RolesResolver` -> `WorkflowsEngine` -> `ContinualRsi` -> user `plugins/*.ts`.
6. **Harness Open & Resume:** Open `Harness` with `models`, `registry`, `telemetry`, and `resolveConversationEnv`; bind `root` conversation with `modelTools: [replExecTool]` and call `harness.resume()`.

---

## 3. Day-1 Persistent Python REPL, OS Sandbox & Host RPC Bridge

### 3.1 Underlying Host Tools (`ExtendedCodingTools`, `callers: ["tools"]`)
- **`read`** (`replay: "safe"`): Pi Durable `read` (lines or `ImageContent`).
- **`write`** (`replay: "unsafe"`): Serialized per `env.id` + path; `scanContent()` checked.
- **`edit`** (`replay: "unsafe"`): Exact substring replacement returning `{ path, replacements, unifiedDiff }` for TUI rendering.
- **`bash`** (`replay: "unsafe"`): Pi Durable `bash` returning `{ output, truncated, fullOutputPath?, exitCode }`.
- **`glob`** / **`find`** (`replay: "safe"`): `env.listFiles()` or `rg --files`; capped at `5,000` entries.
- **`grep`** (`replay: "safe"`): `rg --json --max-count 200` (no shell).
- **`ls`** (`replay: "safe"`): Pages `env.openDirReader(path)`.

### 3.2 `repl_exec` Tool & Non-Blocking Workflow Semantics
- Exposed as the sole model tool (`callers: ["model"]`, `replay: "unsafe"`), accepting `{ code: string, timeoutMs?: number }`.
- Cells always run to completion within `timeoutMs` (default `120,000 ms`, max `600,000 ms`). Long-running `wf.run(...)`, `wf.review_loop(...)`, `wf.checkpoint(...)`, and background `subagents.run(...)` enqueue durable Pi Durable tasks and return `WorkflowHandle(run_id, status="running")` immediately. On settlement, Pi Durable wakes the conversation on the **next turn** with the structured result bound to `_wf_results[run_id]`.

### 3.3 OS-Level Sandboxing (`packages/guardrails/src/sandbox.ts`)
- **macOS (`sandbox-exec`):** Generated Seatbelt profile denying `~/.pi/credentials/`, `~/.ssh/`, `~/.aws/`; read-only workspace for roles lacking `write`/`edit`; socket connect allowed only to `~/.pi/run/repl-<convId>.sock`.
- **Linux (`bwrap`):** Unprivileged user namespace unmounting `~/.pi/credentials/`, mounting workspace `--ro-bind` for read-only roles and `--bind` for write roles, with `--unshare-net` during `rsiOptimize` probes.
- **Fallback:** Docker / Gondolin micro-VM for untrusted repos; opt-in `--no-sandbox` for trusted local dev (emits warning state to TUI footer).

### 3.4 IPC Wire Protocol, Snapshots & Compaction GC
- **IPC:** Unix socket `~/.pi/run/repl-<convId>.sock` (`0600`) or Windows owner-ACL pipe; 32-byte CSPRNG `sessionToken` via stdin + HMAC-SHA256 handshake; 4-byte big-endian `uint32` length prefix (max `64 MiB`) + UTF-8 JSON-RPC 2.0 (`exec`, `tool_call`, `stream_output`, `interrupt`, `snapshot`, `restore`, `gc`).
- **Threads:** IPython `InteractiveShell` (`autoawait = True`) on execution thread + daemon I/O thread bridging sync (`fs.read`) and async (`await refine.run`) calls cleanly via `concurrent.futures.Future`.
- **Turn-Boundary Snapshots:** Async `cloudpickle` + `zstd` snapshot of plain user globals after each settled turn (`<= 8 MiB`/var, `<= 32 MiB` total; newest `20` + fork/SIM pins). `conversation.fork(entryId)` restores nearest snapshot `<= entryId`. Compaction GC spills variables `> 256 KiB` unused for `>= 5` cells to `$TMPDIR/harsi-spill/`.

### 3.5 Python REPL Namespace Contract
- **`fs`:** `read`, `write`, `edit`, `glob`, `grep`, `ls`
- **`sh`:** `run(cmd, cwd=None, timeout=120.0, check=False) -> ShellResult`
- **`mem`:** `current_project`, `search`, `timeline`, `get`, `save`, `summary`
- **`wf`:** `run`, `status`, `review_loop`, `agent`, `parallel`, `pipeline`, `with_worktree`, `checkpoint`
- **`roles`:** `list`, `inspect`, `use`
- **`subagents`:** `run`, `list`, `inspect`, `steer`, `stop`, `retry`
- **`harness`:** `list`, `get`, `upsert_prompt_note`, `upsert_skill`, `delete`
- **`refine`:** `await run(obs)`, `await status()`, `rollback(snap_id)`
- **`tools`:** `list(ns=None)`, `describe(qualified_name)`
- **`compact`:** `await run(instructions=None)`, `await status()`
- **`goal`:** `status`, `checkpoint(note)`, `complete(summary)`

---

## 4. Small Open-Weights Model Ergonomics & Prompt Assembly

### 4.1 Cache-Stable Prompt Section Order
1. `core` (`prompt/core.md`, Tier 3, `tag: false`)
2. `repl-primer` (`<repl-primer>`, static per `ModelProfile` + active role namespaces)
3. `memory-policy` (`<memory-policy>`, `memory/policy.md`)
4. `standing-instructions` (`<standing-instructions>`, `STANDING.md`, Tier 3)
5. `role` (`<role>`, resolved Markdown role body)
6. `prompt-addenda` (`<harness-notes>`, updated only at turn boundaries)
7. `goal-state` (`<active-goal>`, only when `/goal` is active)
8. `instructions` (`<instructions>`, per-conversation string)

### 4.2 `ModelProfile` & Self-Correcting Ergonomics
- **`"small"` vs `"frontier"`:** Resolved from `manifest.json` globs or model metadata (`contextWindow <= 65536`, `!reasoning` + `<= 32B`, or low-cost open weights).
- **`"small"` profile controls:** ~450-token primer with 4 few-shot idioms (vs ~150-token frontier card), `3,000`-char stdout cap (vs `4,000`), auto-strip of double-wrapped ```` ```python ```` fences, and automatic sync execution + 1-line `await` hint on unawaited async calls.
- **Client-side validation (`validators.py`):** Returns compact `ToolArgumentError` with exact signature + 1-line example instead of raw Python tracebacks.
- **Spillover:** Truncated stdout saves full text in `_last_out` and returns 60% head + 40% tail with a slicing hint.
- **On-demand docs:** `tools.describe("ns.fn")` reads Tier-1-editable 8-line cards from `~/.pi/harness/tools/guidance/<ns>.json`.

---

## 5. Provider, OAuth & `better-custom` Architecture

- **Baseline OAuth & Ambient Auth (`FileCredentialStore`):** `~/.pi/credentials/auth.json` (`0600`, atomic rename + `proper-lockfile` mutex) supporting Anthropic (Claude Pro/Max OAuth), OpenAI (ChatGPT OAuth + `openai-codex`), GitHub Copilot (device-code OAuth), OpenRouter (PKCE), Google (`GEMINI_API_KEY` / Vertex ADC), and Amazon Bedrock.
- **`better-custom-bridge` (`better-custom` v2.0+):** Splits non-secret definitions (`~/.pi/harness/providers/better-custom/custom-providers.json` + `custom-provider-sync.json`, Tier 2) from secrets (`~/.pi/credentials/custom-providers-auth.json`, Tier 3 `0600`). Maps `custom.<slug>` IDs and protocols (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`) with `compat` flags for Ollama/vLLM/SGLang, runs non-blocking startup `models.dev` catalog sync, supports `/models` discovery, and hot-reloads into `Models` via `models.setProvider(...)`.
- **Model Aliases:** `manifest.json` maps logical aliases (`fast`, `coder`, `reviewer`, `oracle`, `optimizer`, `local-small`) resolved per-call -> role frontmatter -> conversation -> `defaultModel`.

---

## 6. Single-Runtime Deterministic Workflows & Agent Roles

### 6.1 Workflow Engine (`packages/workflows`, Python Inline + Compiled TS, No QuickJS)
- **SQLite Journal (`wf_runs`, `wf_steps`):** Every step (`agent`, `agent_create`, `agent_send`, `parallel`, `pipeline`, `worktree`, `checkpoint`, `shell`, `wf_fn`) records `input_digest`, `status`, and `output_json`. Completed steps replay from journal with zero duplicate model/shell calls; mismatched digests throw `DivergentWorkflowReplayError`.
- **Structured JSON-Schema Output:** `wf.agent(task, schema=...)` mounts a terminal `workflow_result` tool validated by `@earendil-works/pi-schema`, with up to `2` `onYield` repair turns on plain-text yield.
- **Worktrees, Checkpoints & Budgets:** `withWorktree(name, fn)` creates `<repo>/.pi/worktrees/<runId>/<name>` bound to `ExecutionEnv` + OS sandbox; `checkpoint(name, payload)` parks `WorkflowTask` on `CheckpointDecisionSignal` (`approve | reject | edit`); soft/hard USD and token caps enforce limits from cumulative `docs["pi.usage"]`.
- **Built-in Functions:** `reviewLoop` (developer/reviewer cycle + optional shell gate) and `rsiOptimize`.

### 6.2 Native Markdown Roles (`packages/roles`)
- **Discovery:** `~/.pi/harness/roles/<role>.md` (global), trusted `<repo>/.pi/harness/roles/<role>.md` (project override), and 5 model-free fallbacks (`scout`, `researcher`, `oracle`, `developer`, `reviewer`).
- **Selector Algebra:** YAML frontmatter `tools`, `skills`, `extensions` evaluate left-to-right (`'!*'` clear, `'*'` parent ceiling, `'!x'` remove, `'x'` add intersected with parent ceiling). Enforced simultaneously across Pi Durable `callable`, Python `allowedNamespaces`, and OS sandbox read-only mounts.
- **Composable Skill Expansion:** Input pre-processor expands inline `/skill:<slug>` tokens into ordered `<skill-ref>` blocks (bounded by role `skills` ceiling) and compiles `->` skill chains into journaled `wf.pipeline()` runs.

---

## 7. Harness Repository Layout, Documents & Tier Classifier

- **Paths:** `~/.pi/credentials/` (Tier 3, outside Git), `~/.pi/trusted-projects.json` (Tier 3), `~/.pi/sessions/` (SQLite + snapshots), `~/.pi/harness/` (Git repo: `manifest.json`, `tui/`, `providers/`, `roles/`, `workflows/`, `prompt/`, `guardrails/`, `memory/`, `tools/`, `skills/`, `scripts/`, `plugins/`, `evals/regression-suite.json`, `sim/sim-log.jsonl`).
- **Pi Durable `Document`s:** `RsiSessionHarnessDoc` (`history: "rewindable", fork: "asOf"`), `RsiFrictionDoc` (cross-session canary window), `GoalDoc` (`/goal` + `/autonomous`).
- **`classifyHarnessDiff(diff)` (Tier 3):** Hard-rejects touches to `../`, symlinks, `.git/`, `~/.pi/credentials/**`, `prompt/core.md`, `guardrails/**`, `sim/**`, or `rsi-optimize.ts` gates. Splits `roles/*.md` (body = Tier 1, frontmatter = Tier 2) and `skills/<slug>/*` (`SKILL.md` = Tier 1, code = Tier 2). Mixed diffs take `max(tiers)`.

---

## 8. Three-Tier Memory, Safety & Dual-Speed RSI

### 8.1 Memory & Safety
- **`scanContent()` (`< 2 ms`):** Blocks PEM keys, cloud/provider token prefixes, high-entropy secret assignments, Unicode Tag/bidi-override chars, XML tag breakouts, and exfiltration directives. Recalled memories render inside `<memory-context>`.
- **Live Capture:** `STANDING.md` (`20` entries / `2,000` chars); inline correction detector; periodic review (`10` turns / `15` tool calls); `beforeCompact` `mem_session_summary` flush (`60,000 ms` cap); duplicate-guarded `SKILL.md` synthesis (trigram Jaccard `>= 0.72`).
- **Hot Memory (`Engram >= 3.7.2` + Embedded Fallback):** `GET /compatibility` handshake, `mem_current_project`, post-save `mem_get_observation` byte check, provenance stamping. Falls back to `local_fts_fallback` SQLite FTS5 if `engram` is absent.
- **Cold Graph (`Cognee`, v1.1):** Deferred to v1.1 (`cognee_outbox` stubbed).
- **Optimizer Memory (`SIM`, `sim/sim-log.jsonl`):** Append-only `SimRecord` log grouped by `rootCauseId` recording promoted, rejected, and reverted attempts with full provenance.

### 8.2 Dual-Speed Self-Improvement & Scoped Canary Rollback
- **Fast Loop (`refine.run`):** Non-blocking `RefinePlanTask` proposes minimal Tier-1 session overlays (`<= 1,200` chars) applied to `RsiSessionHarnessDoc` at the next turn boundary. Instant rollback via `refine.rollback()` or `/harness undo`.
- **Deep Loop (`rsiOptimize`):** `diagnose` -> `propose` (`parallel` `K = 2` or `sequential`) -> `probe` (`parallel()` + `withWorktree()` + `conversation.fork(preFailureEntryId)` in OS-sandboxed worktrees) -> `compose_and_gate` (100% regression pass, intact Tier 3 digests, clean `scanContent()`, positive composite $\Delta S = 0.45\Delta\text{GatePass} - 0.25\Delta\text{ReplErrorRate} - 0.15\frac{\Delta\text{Turns}}{\text{Turns}_{\text{base}}} - 0.15\frac{\Delta\text{Cost}}{\text{Cost}_{\text{base}}}$) -> `commit_and_log`. Tier 1 auto-commits; Tier 2 pauses on `checkpoint("approve-tier2-edit", scorecard)`.
- **Scoped Cross-Session Canary Rollback:** Monitors `20` turns (`minTurns: 15` across `>= 2` sessions). Auto-reverts Tier 1 commits only on namespace-scoped error spikes (`>= +0.15`) or `>= 3` targeted corrections across `>= 2` sessions; single-session spikes emit `"canary_warning"` without poisoning SIM.
- **Bounded Autonomous Mode:** `/goal`, `/heartbeat` (`sleepUntil`), and `/autonomous --gate "<cmd>"` (workspace-diff-aware via `git write-tree` hash caching).

---

## 9. Headless CLI Utilities (`harsi doctor` & `harsi replay`)

- **`harsi doctor [--fix]`:** Preflight check for Node/Python venv (`--fix` recreates), OS sandbox live credential-denial self-test, Engram/FTS5 status, OAuth/`better-custom` auth health, `~/.pi/harness/` Git status, Tier 3 SHA-256 digests, and role YAML lint.
- **`harsi replay <convId> --from <entryId> [--model <alias>] [--role <role>] [--dry-run]`:** Forks a past conversation at `<entryId>` inside an isolated worktree to reproduce failures or benchmark prompt/role changes locally.

---

## 10. Host-to-TUI Contract (Boundary with `harsi-tui-SPEC.md`)

The backend exposes a clean, typed `HarsiHostClient` interface (in-process or over local socket) consumed by `packages/cli` (`harsi-tui-SPEC.md`):
- **Streams:** `watchConversation(convId)` (transcript entries + streaming chunks + `docs["pi.live"].nestedTools`), `watchTaskGraph()` (workflows, subagents, checkpoints, Gantt timings), `watchStatus()` (`role`, `model`, `modelProfile`, `harnessSha`, `sessionOverlayCount`, `sandboxMode`, `rsiPaused`, `usageUsd`, `contextTokens`, `diagnostics[]`).
- **Commands:** `submitPrompt(rawInput)` (handles `/skill:` composition + `->` chaining), `switchModel(id)`, `switchRole(name)`, `resolveCheckpoint(runId, stepKey, decision)`, `steerSubagent(id, msg)`, `stopSubagent(id)`, `retrySubagent(id)`, `getHarnessDiff()`, `undoLastHarnessEdit(logToSim)`, `setRsiPaused(bool)`, `previewContext(convId)` (returns ordered sections + per-section token counts + cache boundary), `listSimRecords(rootCauseId?)`, `getAutocompleteIndex()` (commands, workflows, skills, roles, workspace files, Engram topics), and `manageCustomProviders(...)` / `manageSkills(...)` / `runOAuthLogin(providerId)`.

---

## 11. Backend Phased Plan & Verification Matrix

| Phase | Deliverables | Verification Tests |
| :--- | :--- | :--- |
| **Phase 0: Dependency Spike** | Install & pin `@earendil-works/pi-*`; build `packages/core/src/adapters/` against real `.d.ts` | `npm ci && npm run typecheck`; SQLite `Harness` + `fauxProvider()` smoke test |
| **Phase 1: Core, Providers, Guardrails & `doctor`** | `core`, `providers`, `guardrails`, `FileCredentialStore` (`flock`), `better-custom-bridge`, `scanContent()`, `STANDING.md`, Tier-3 pin, OS sandbox, `harsi doctor` | Storage conformance; 8-worker OAuth lock test; `scanContent()` corpus; OS sandbox red-team test denying `~/.pi/credentials/auth.json` |
| **Phase 2: Sandboxed Python REPL & Small-Model Ergonomics** | `python/harsi_kernel`, `packages/repl`, HMAC Unix-socket RPC, `tools.describe()`, `_last_out`, turn-boundary snapshots & GC, `ModelProfile`, `previewContext()` | 50-turn stateful REPL + SIGKILL recovery; `fork()` snapshot restore; `ToolArgumentError` format; 10-turn prompt-cache stability |
| **Phase 3: Roles & Single-Runtime Workflows** | `packages/roles`, `packages/workflows`, `wf_steps` journal (Python + TS, no QuickJS), `workflow_result`, `withWorktree`, `checkpoint`, `reviewLoop`, composable `/skill:` parser | Crash/resume replay (0 duplicate model calls); `DivergentWorkflowReplayError`; read-only `scout` RPC + OS sandbox red-team test |
| **Phase 4: Memory (`Engram` + FTS5 Fallback + `Hermes`)** | `packages/memory`, Engram handshake + post-save byte check, `local_fts_fallback`, inline correction detector, `beforeCompact` flush, Jaccard `SKILL.md` guard | 2-session Engram upsert; missing-Engram FTS5 fallback; pre-compaction flush; duplicate `SKILL.md` block; `STANDING.md` cap |
| **Phase 5: Dual-Speed RSI & `harsi replay`** | `packages/rsi`, `RefinePlanTask`, `rsiOptimize`, `SimRecord`, scoped cross-session canary rollback, `harsi replay` | Scripted `fauxProvider` E2E: 3 errors -> `refine.run()` -> `rsiOptimize` worktree -> Tier 1 commit + Tier 2 `checkpoint()` -> single-session `canary_warning` -> multi-session `git revert` + SIM log |
| **Phase 6 (v1.1 Add-Ons)** | Async Cognee worker (`cognee_outbox`); A2A 1.0 HTTP/SSE server | Cognee cluster recall test; A2A multi-client isolation test |
