# Phase 5: Dual-Speed RSI, Scoped Canary Rollback, Autonomous Mode & `harsi replay`

**Slug:** `phase-5-dual-speed-rsi-and-replay`  
**Master Spec Reference:** `specs/harsi-agent-SPEC.md` (Sections 1.1, 1.2, 1.3, 2, 7, 8.1, 8.2, 9, 10, 11)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Implement `packages/rsi` (`@harsi/rsi`) and headless `harsi replay` in `packages/cli` to complete `harsi` v1.0 Core:
1. Optimizer-isolated **SIM store** (`<piHome>/harness/sim/sim-log.jsonl`) grouping all candidate edits (`promoted`, `rejected`, `reverted`) by `rootCauseId` with full provenance and strict isolation from task-solving conversations/roles.
2. **Fast-loop online refinement (`RefinePlanTask`)** proposing minimal Tier-1 session overlays (`<= 1,200` chars) applied to `RsiSessionHarnessDoc` at turn boundaries with instant `refine.rollback(snap_id)` / `/harness undo`.
3. **Deep-loop harness evolution (`rsiOptimize`)** workflow function (`diagnose -> propose [parallel K=2 | sequential] -> probe [withWorktree + conversation.fork + OS sandbox] -> compose_and_gate [100% regression + Tier-3 digests + scanContent + ΔS > 0] -> commit_and_log [Tier-1 auto-commit | Tier-2 checkpoint]`).
4. **Scoped cross-session canary rollback** (`20`-turn window, `minTurns: 15`, `minSessions: 2`; single-session spikes emit `"canary_warning"` without poisoning SIM; multi-session error spikes `>= +0.15` or `>= 3` targeted corrections trigger automatic `git revert` + SIM `"reverted"` log).
5. **Bounded autonomous mode** (`/goal`, `/heartbeat`, `/autonomous --gate "<cmd>"` with `git write-tree` hash caching).
6. **`harsi replay <convId> --from <entryId> [--model <alias>] [--role <role>] [--dry-run]`** CLI utility forking a past conversation inside an isolated Git worktree.
7. In-process **`HarsiHostClient`** implementation fulfilling Section 10's Host-to-TUI contract.

## Scope

1. **Optimizer Memory & Strict SIM Isolation (`packages/rsi/src/sim-store.ts`)**
   - Append-only JSONL store at `<piHome>/harness/sim/sim-log.jsonl` persisting `SimRecord`:
     - `id`, `rootCauseId`, `outcome` (`"promoted" | "rejected" | "reverted"`), `tier` (`1 | 2 | 3`), `mode` (`"parallel" | "sequential"`), `rationale`, `predictedOutcome`, `observedOutcome`, `scoreDelta`, `changedFiles`, `commitSha?`, `revertedCommitSha?`, `provenance`, `createdAt`.
   - Grouping & query helpers (`listRecords(rootCauseId?)`, `listByRootCause(rootCauseId)`, `summarizeRootCause(rootCauseId)`).
   - Strictly isolated from task-solving conversations and roles (only host-internal `rsiOptimize` / `CanaryMonitor` / `HarsiHostClient.listSimRecords` access `<piHome>/harness/sim/`; worker tools and `repl_exec` remain blocked by `guardToolPath` and `classifyHarnessDiff`).

2. **Fast Loop (`RefinePlanTask` & `packages/rsi/src/fast-loop.ts`)**
   - Durable Pi Durable `RefinePlanTask` (`defineTask` via `packages/core/src/adapters/`).
   - Non-blocking `refine.run(obs)` enqueues `RefinePlanTask`, proposes minimal Tier-1 session overlays (`<= 1,200` chars total, `scanContent()` clean), and applies them to `RsiSessionHarnessDoc` at the next turn boundary (recording a rewindable snapshot ID `snap_id`).
   - `refine.status()` returns active/completed refine tasks and overlay history; `refine.rollback(snap_id)` restores `RsiSessionHarnessDoc` to the prior snapshot instantaneously.
   - Aligns `harness.upsert_prompt_note` argument handling (`content` and `note`) and wires `harness.list`, `harness.get`, `harness.upsert_prompt_note`, `harness.upsert_skill` (delegating to `@harsi/memory`'s duplicate-guarded `synthesizeSkill()`), and `harness.delete` (`callers: ["tools"]`).

3. **Deep Loop (`rsiOptimize` Workflow Function, `packages/rsi/src/rsi-optimize.ts`)**
   - Registered via `@harsi/workflows`'s `defineWorkflowFunction("rsiOptimize", ...)`.
   - Five stages:
     1. **`diagnose`**: analyzes `RsiFrictionDoc` events + failure observation + prior `SimRecord`s for `rootCauseId` -> structured diagnosis.
     2. **`propose`**: generates candidate harness edits in `parallel` (`K = 2`) or `sequential` mode across the declarative Git-versioned harness levers (`manifest.json`, `roles/*.md`, `workflows/`, `prompt/`, `memory/`, `tools/guidance/`, `skills/`, `scripts/`).
     3. **`probe`**: evaluates candidates in parallel inside isolated Git worktrees (`withWorktree()`) using `conversation.fork(preFailureEntryId)` + OS-sandboxed (`--unshare-net`) execution against the failure reproducer and `<piHome>/harness/evals/regression-suite.json`.
     4. **`compose_and_gate`**: computes the exact Section 8.2 composite score delta:
        $$\Delta S = 0.45\Delta\text{GatePass} - 0.25\Delta\text{ReplErrorRate} - 0.15\frac{\Delta\text{Turns}}{\text{Turns}_{\text{base}}} - 0.15\frac{\Delta\text{Cost}}{\text{Cost}_{\text{base}}}$$
        and enforces ALL hard gates (fail-closed):
        - `classifyHarnessDiff(diff)` is Tier 1 or Tier 2 (Tier 3 hard-rejected and logged to SIM as `"rejected"`).
        - `verifyTier3Digests()` passes with zero tampering.
        - `scanContent()` is clean across all modified file contents.
        - Regression suite pass rate is `100%` (`1.0`).
        - $\Delta S > 0$.
        Rejected candidates are logged to `SimStore` (`outcome: "rejected"`).
     5. **`commit_and_log`**:
        - **Tier 1 edits:** auto-commit to `<piHome>/harness/` Git repo, append `SimRecord` (`outcome: "promoted"`, `commitSha`), and register the commit with `CanaryMonitor`.
        - **Tier 2 edits:** park via `checkpoint("approve-tier2-edit", scorecard)` on `CheckpointDecisionSignal`; commit + log `"promoted"` only on `"approve"`/`"edit"`, or log `"rejected"` without committing on `"reject"`.

4. **Scoped Cross-Session Canary Rollback (`packages/rsi/src/canary.ts`)**
   - Tracks promoted Tier-1 commits over a monitoring window (defaults: `windowTurns: 20`, `minTurns: 15`, `minSessions: 2`, `errorSpikeThreshold: 0.15`, `targetedCorrectionThreshold: 3`).
   - Scopes error rate and user corrections to the commit's target namespace(s).
   - **Single-session guard:** when error rate delta `>= +0.15` or targeted corrections `>= 3` occur within only 1 session (`sessions.size < minSessions`), emits `{ status: "canary_warning", ... }` WITHOUT reverting Git and WITHOUT writing a `"reverted"` entry to `sim/sim-log.jsonl`.
   - **Multi-session auto-revert:** once `sessions.size >= minSessions` AND (`(totalTurns >= minTurns && errorRateDelta >= 0.15)` OR `targetedCorrections >= 3`), automatically executes `git revert --no-edit <commitSha>` in `<piHome>/harness/`, re-verifies Tier-3 digests, and appends a `SimRecord` (`outcome: "reverted"`, `revertedCommitSha: commitSha`) to `sim/sim-log.jsonl`.
   - Supports `setRsiPaused(paused: boolean)` and `undoLastHarnessEdit(logToSim: boolean)`.

5. **Bounded Autonomous Mode (`packages/rsi/src/autonomous.ts`)**
   - Implements `/goal` (`GoalDoc` management), `/heartbeat` (bounded scheduled loop with `sleepUntil` / delay & pause/stop controls), and `/autonomous --gate "<cmd>"`:
     - Validates gate command via `guardToolCommand()`.
     - Computes workspace `git write-tree` hash before executing the gate; caches gate result by tree hash so identical workspace trees do not re-run the shell gate redundantly.
     - Enforces `maxIterations` and `rsiPaused` hard stop boundaries.

6. **`ContinualRsi` Extension & `HarsiHostClient` (`packages/rsi/src/rsi-extension.ts`, `packages/rsi/src/host-client-impl.ts`)**
   - `createContinualRsiExtension(...)` registers `RefinePlanTask`, `rsiOptimize`, `refine.*` and `harness.*` tools (`callers: ["tools"]`), friction event tracking in `RsiFrictionDoc`, and canary observation hooks.
   - `createHarsiHostClient(...)` implements the full `HarsiHostClient` interface from `@harsi/core` (`watchConversation`, `watchTaskGraph`, `watchStatus`, `submitPrompt`, `switchModel`, `switchRole`, `resolveCheckpoint`, `steerSubagent`, `stopSubagent`, `retrySubagent`, `getHarnessDiff`, `undoLastHarnessEdit`, `setRsiPaused`, `previewContext`, `listSimRecords`, `getAutocompleteIndex`, `manageCustomProviders`, `manageSkills`, `runOAuthLogin`).

7. **Headless CLI `harsi replay` (`packages/cli/src/replay.ts`, `packages/cli/src/main.ts`)**
   - Supports: `harsi replay <convId> --from <entryId> [--model <alias>] [--role <role>] [--dry-run] [--pi-home <dir>] [--workspace <dir>] [--session-db <path>] [--prompt <text>] [--json]`
   - Opens the session SQLite DB, creates an isolated Git worktree for the workspace (cleaning it up on exit), forks `<convId>` at `<entryId>` (`conversation.fork(entryId)` + REPL snapshot restore if available), resolves `--model` alias and `--role` overrides, and either outputs dry-run plan/context preview (`--dry-run`) or executes a replay turn in the isolated worktree and outputs structured results/diff.
   - Updates `packages/cli/src/main.ts` help text to document both `harsi doctor [--fix] [--engram-url <url>]` and `harsi replay <convId> --from <entryId> ...`.

8. **Workspace & Strict Boundary Wiring**
   - Add `packages/rsi` (with `tsconfig.json` and `tsconfig.test.json`) to root `package.json` (`workspaces`, `build`, `typecheck`, `test`) and root `tsconfig.json` references.
   - Keep ALL direct imports of `@earendil-works/pi-durable` and `@earendil-works/pi-ai` strictly inside `packages/core/src/adapters/`.
   - Zero `as any`, `@ts-ignore`, or `@ts-expect-error` anywhere in source or test files.

## Acceptance Criteria

1. `packages/rsi` implements `SimStore` (`<piHome>/harness/sim/sim-log.jsonl`) persisting `SimRecord`s grouped by `rootCauseId` with `promoted`/`rejected`/`reverted` outcomes and provenance, while enforcing strict SIM isolation (task-solving conversations/roles cannot read or write `<piHome>/harness/sim/` via tools or `repl_exec`).
2. Fast-loop `RefinePlanTask` (`refine.run(obs)`, `refine.status()`, `refine.rollback(snap_id)`) runs non-blocking, enforces the `<= 1,200`-char Tier-1 overlay cap + `scanContent()`, applies overlays to `RsiSessionHarnessDoc` at turn boundaries, and rolls back cleanly to prior snapshots via `refine.rollback(snap_id)` and `undoLastHarnessEdit()`; `harness.*` REPL tools (`list`, `get`, `upsert_prompt_note`, `upsert_skill`, `delete`) work end-to-end.
3. Deep-loop `rsiOptimize` implements all 5 stages (`diagnose -> propose [parallel K=2 | sequential] -> probe [withWorktree + conversation.fork + OS sandbox] -> compose_and_gate -> commit_and_log`), computes exact composite $\Delta S$, hard-rejects Tier-3 diffs / tampered digests / unsafe `scanContent()` / `< 100%` regression pass / $\Delta S \le 0$ (logging rejected attempts to `SimStore`), auto-commits valid Tier-1 edits to `<piHome>/harness/` Git repo, and parks Tier-2 edits on `checkpoint("approve-tier2-edit", scorecard)` via `CheckpointDecisionSignal`.
4. Scoped cross-session canary rollback enforces `windowTurns: 20`, `minTurns: 15`, `minSessions: 2`, namespace-scoped error spike `>= +0.15`, and `>= 3` targeted corrections: a single-session spike emits `"canary_warning"` WITHOUT reverting Git or poisoning `sim-log.jsonl`, whereas a multi-session spike (`>= 2` sessions) automatically executes `git revert` on `<piHome>/harness/` and appends a `"reverted"` `SimRecord`.
5. **Scripted `fauxProvider` Full E2E RSI Lifecycle Test:** executes the complete Phase 5 verification scenario from Section 11 in one continuous E2E flow: `3` errors recorded -> `refine.run()` fast-loop overlay -> `rsiOptimize` in isolated worktree -> Tier-1 auto-commit AND Tier-2 `checkpoint("approve-tier2-edit")` approval -> single-session `"canary_warning"` (no revert, no SIM poison) -> multi-session breach triggering automatic `git revert` + SIM `"reverted"` log entry.
6. Bounded autonomous mode implements `/goal`, `/heartbeat`, and `/autonomous --gate "<cmd>"` with `git write-tree` hash caching (proving unchanged workspace trees reuse cached gate results without re-running the shell command, changed trees re-run the gate, and `rsiPaused` stops the loop).
7. `harsi replay <convId> --from <entryId> [--model <alias>] [--role <role>] [--dry-run]` forks a real persisted Pi Durable conversation at `<entryId>` inside an isolated Git worktree (and cleans up the worktree), resolves model alias & role overrides, works in both `--dry-run` and live replay mode (with `fauxProvider`), and leaves the original workspace untouched.
8. `createHarsiHostClient()` implements Section 10's `HarsiHostClient` contract, all direct `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports remain strictly inside `packages/core/src/adapters/` (verified by `adapter-isolation.test.ts`), zero `as any`/`@ts-ignore`/`@ts-expect-error`, and `npm ci && npm run build && npm run typecheck && npm test` passes with zero errors across all 9 workspace packages (`core`, `guardrails`, `providers`, `repl`, `roles`, `workflows`, `memory`, `rsi`, `cli`).
