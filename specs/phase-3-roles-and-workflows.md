# Phase 3: Roles & Single-Runtime Workflows

**Slug:** `phase-3-roles-and-workflows`  
**Master Spec Reference:** `specs/harsi-agent-SPEC.md` (Sections 1.2, 1.3, 2, 6, 10, 11)  
**Branch:** `specloop/harsi-agent-v1-core`

## Goal

Implement the native Markdown roles system (`packages/roles`) with left-to-right capability selector algebra, triple-layer enforcement (Pi Durable callable tools + Python REPL namespaces + OS sandbox read-only mounts), and composable `/skill:` + `->` pipeline expansion, alongside the single-runtime deterministic workflow engine (`packages/workflows`, Python inline + compiled TS, **zero QuickJS**) backed by SQLite `wf_runs`/`wf_steps` journaling, `WorkflowTask` + `CheckpointDecisionSignal`, `workflow_result` JSON-schema validation with `onYield` repair, `withWorktree`, budget caps, `reviewLoop`, and subagent lifecycle controls.

## Scope

1. **Native Markdown Roles & Composable Skills (`packages/roles/`, `@harsi/roles`)**
   - **Role Discovery & Trust Boundary:**
     - Discovers roles in precedence order:
       1. Project-local `<repo>/.pi/harness/roles/<role>.md` **only if `<repo>` is explicitly trusted** in `<piHome>/trusted-projects.json` (untrusted repos must have project role overrides ignored with a structured warning diagnostic).
       2. Global `<piHome>/harness/roles/<role>.md`.
       3. Five built-in model-free fallback roles (`scout`, `researcher`, `oracle`, `developer`, `reviewer`), with `scout`, `researcher`, and `oracle` strictly read-only (`tools: ['!*', 'read', 'glob', 'find', 'grep', 'ls']`), `reviewer` read-only on workspace files (`tools: ['!*', 'read', 'glob', 'find', 'grep', 'ls', 'bash']`, `workspaceReadOnly: true`), and `developer` full coding (`tools: ['*']`).
     - Reuses `parseMarkdownFrontmatter` and `lintRoleMarkdown` from `@harsi/guardrails`.
   - **Selector Algebra (`evaluateCapabilitySelectors(selectors, parentCeiling)`):**
     - Applies left-to-right to YAML frontmatter `tools`, `skills`, and `extensions`:
       - `'!*'` clears current set to empty.
       - `'*'` resets current set to `parentCeiling`.
       - `'!x'` removes `x` from current set.
       - `'x'` adds `x` **intersected with `parentCeiling`** (strictly monotonic: a role can never escalate beyond its parent ceiling).
     - Computes `ResolvedRoleProfile`: `name`, `source` (`"project" | "global" | "builtin"`), optional `model` alias, `body`, `allowedTools`, `allowedSkills`, `allowedExtensions`, `allowedNamespaces`, and `workspaceReadOnly` (`true` unless `write` or `edit` is in `allowedTools`).
   - **Triple-Layer Enforcement (`RolesResolver` extension):**
     - Enforces resolved role ceilings simultaneously across:
       1. Pi Durable `callable` / tool execution guards (blocking disallowed host tools),
       2. Python REPL `allowedNamespaces` and per-tool RPC checks (e.g., `scout` cannot invoke `fs.write`, `fs.edit`, or `sh.run`), and
       3. OS sandbox `readOnly: role.workspaceReadOnly` (`--ro-bind` in `bwrap` / Seatbelt `deny file-write*`), so raw Python `open(..., "w")` inside `repl_exec` is kernel-denied for read-only roles like `scout`.
     - Registers `roles.list`, `roles.inspect`, `roles.use` host tools (`callers: ["tools"]`) wired cleanly into `ReplExtension`.
   - **Composable Skill Expansion (`packages/roles/src/skill-parser.ts`):**
     - Parses raw prompts (for `submitPrompt(rawInput)`):
       - Expands inline `/skill:<slug>` tokens into ordered `<skill-ref slug="<slug>">...</skill-ref>` blocks loaded from `<piHome>/harness/skills/<slug>/SKILL.md` (or trusted `<repo>/.pi/harness/skills/<slug>/SKILL.md`), bounded by the active role's `allowedSkills` ceiling (disallowed or missing skills fail closed with clear diagnostics).
       - Compiles `->` skill chains (e.g., `/skill:plan -> /skill:implement -> /skill:review ...`) into a structured `SkillPipelinePlan` executable via journaled `wf.pipeline()`.

2. **Single-Runtime Deterministic Workflow Engine (`packages/workflows/`, `@harsi/workflows`)**
   - **No QuickJS:** Pure TypeScript + Python inline execution only; zero QuickJS or JS-VM dependencies anywhere in the workspace.
   - **SQLite Journal (`wf_runs`, `wf_steps`):**
     - Uses Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) on the session SQLite DB (or dedicated journal path).
     - `wf_runs`: `run_id`, `workflow_name`, `status` (`running | paused | completed | failed | cancelled`), `input_json`, `output_json`, `error_json`, `soft_budget_usd`, `hard_budget_usd`, `soft_budget_tokens`, `hard_budget_tokens`, `spent_usd`, `spent_tokens`, `created_at`, `updated_at`.
     - `wf_steps`: primary key `(run_id, step_key)`, `step_type` (`agent | agent_create | agent_send | parallel | pipeline | worktree | checkpoint | shell | wf_fn`), `input_digest` (SHA-256 of canonicalized step input), `status` (`running | completed | failed | parked`), `output_json`, `started_at`, `completed_at`.
     - **Crash/Resume Replay:** Re-running a `run_id` replays every `completed` step from `wf_steps` when `input_digest` matches, executing **zero** duplicate model calls, shell commands, or side effects.
     - **Divergence Guard:** Replaying a `step_key` with a mismatched `input_digest` throws `DivergentWorkflowReplayError` (including `runId`, `stepKey`, `expectedDigest`, `actualDigest`).
   - **Durable `WorkflowTask`, `CheckpointDecisionSignal` & Non-Blocking Wake:**
     - Implements Pi Durable `WorkflowTask` (`defineTask`) and `CheckpointDecisionSignal` (`defineSignal`) via `packages/core/src/adapters/`.
     - Calling `wf.run(...)`, `wf.review_loop(...)`, `wf.pipeline(...)`, etc. from `repl_exec` enqueues `WorkflowTask` and returns `WorkflowHandle { run_id, status: "running" }` immediately without blocking the cell.
     - On workflow settlement, wakes the parent conversation on a new turn with the structured output injected into `_wf_results[run_id]` (including handling `wfResults` in `python/harsi_kernel/worker.py`'s `_handle_configure`).
     - `checkpoint(name, payload)` parks `WorkflowTask` (persisting `parked` step + payload) until `CheckpointDecisionSignal` (`{ decision: "approve" | "reject" | "edit", editedPayload?, reason? }`) is delivered, then resumes and records the resolved decision in `wf_steps`.
   - **Workflow Primitives & Structured `workflow_result`:**
     - `agent(task, options?)`: runs a child Pi Durable conversation (honoring `role`, `model`, `cwd`/`env`, and optional JSON Schema / `@earendil-works/pi-schema` validator). When `schema` is provided, mounts a terminal `workflow_result` tool validated by `@earendil-works/pi-schema`; if the model yields plain text without calling `workflow_result` (or produces invalid payload), runs up to `2` `onYield` repair turns before failing cleanly.
     - `agentCreate(name, options?)` & `agentSend(handle, message)`: persistent multi-turn child conversation steps journaled as `agent_create` and `agent_send`.
     - `parallel(branches)`: concurrent execution with independent per-branch journaling and deterministic output ordering.
     - `pipeline(stages, initialInput)`: sequential stage chaining with journaled intermediate outputs.
     - `withWorktree(name, fn)`: creates `<repo>/.pi/worktrees/<runId>/<name>` via `git worktree add`, executes `fn` bound to an isolated `ExecutionEnv` + OS sandbox rooted at the worktree, and cleans up the worktree on completion (preserving metadata in `wf_steps`).
     - `shell(cmd, options?)`: guarded by `guardToolCommand()` and journaled.
     - `defineWorkflowFunction(name, fn)`: registers named reusable workflows.
     - **Budgets:** Tracks cumulative USD and token usage from `docs["pi.usage"]` across all agent steps in a run; emits soft-budget warnings and fails closed with `WorkflowBudgetExceededError` on hard USD/token cap breaches.
   - **Built-in Starter Function (`reviewLoop`):**
     - `reviewLoop({ task, maxRounds?, developerRole?, reviewerRole?, shellGate? })`: runs developer -> optional shell gate -> reviewer (`workflow_result` schema `{ approved: boolean, summary: string, issues?: string[] }`) loop up to `maxRounds`, feeding shell gate or reviewer feedback back to the developer on subsequent rounds.
   - **Subagent Lifecycle Controls (`subagents.*`) & `WorkflowsEngine` Extension:**
     - Registers `wf.run`, `wf.status`, `wf.review_loop`, `wf.agent`, `wf.parallel`, `wf.pipeline`, `wf.with_worktree`, `wf.checkpoint`, and `subagents.{run,list,inspect,steer,stop,retry}` tools (`callers: ["tools"]`) routed cleanly from `repl_exec`.
     - Aligns `wf.checkpoint` parameter naming (`name`/`label`) cleanly between `python/harsi_kernel/namespaces/wf.py` and `packages/workflows`.

3. **Workspace & Adapter Integration**
   - Add `packages/roles` and `packages/workflows` (including `tsconfig.test.json` for both) to root `package.json` `workspaces`, `build`, `typecheck`, and `test`, plus root `tsconfig.json` project references.
   - Keep ALL direct imports of `@earendil-works/pi-durable` and `@earendil-works/pi-ai` strictly inside `packages/core/src/adapters/` (zero exceptions).
   - Zero `as any`, `@ts-ignore`, or `@ts-expect-error` anywhere in source or test files.

## Non-Goals (Deferred to Later Phases)

- Engram HTTP / FTS5 / Hermes memory backend (Phase 4).
- `rsiOptimize`, `refine.run`, SIM log, canary rollback, `harsi replay` (Phase 5 — Phase 3 provides the `WorkflowTask` / `withWorktree` / `parallel` / `checkpoint` primitives that Phase 5's `rsiOptimize` builds on).

## Acceptance Criteria

1. `packages/roles` implements role discovery (trusted project overrides -> global `<piHome>/harness/roles/` -> 5 built-in fallbacks `scout`, `researcher`, `oracle`, `developer`, `reviewer`), rejects untrusted project role overrides, and implements left-to-right selector algebra (`'!*'` clear, `'*'` parent ceiling, `'!x'` remove, `'x'` add intersected with parent ceiling) across `tools`, `skills`, and `extensions` with unit tests proving monotonic non-escalation.
2. `packages/roles` implements composable `/skill:<slug>` expansion into ordered `<skill-ref>` blocks (bounded by role `allowedSkills` ceiling) and compiles `->` skill chains into journaled `wf.pipeline()` plans, verified by tests including unauthorized skill rejection and multi-stage `->` pipeline execution.
3. Triple-layer role enforcement is verified by a live read-only `scout` red-team test running through `repl_exec` + `bwrap`: `scout` can call `fs.read`/`fs.glob`/`fs.grep`/`fs.ls`, is denied at the RPC/Pi-Durable tool layer when calling `fs.write`, `fs.edit`, or `sh.run`, AND is kernel-denied by the `bwrap` OS sandbox when attempting raw Python `open("<workspace>/pwn.txt", "w")` or reading `<piHome>/credentials/auth.json`.
4. `packages/workflows` implements SQLite `wf_runs`/`wf_steps` journaling with zero QuickJS dependencies anywhere in the repo, and a crash/resume replay test interrupts a multi-step workflow mid-run, restarts against the same SQLite DB, and proves completed steps replay from `wf_steps` with **0 duplicate model calls** while remaining steps finish cleanly.
5. Replaying a workflow step with a changed input against an existing `wf_steps` record throws `DivergentWorkflowReplayError` with `runId`, `stepKey`, `expectedDigest`, and `actualDigest`.
6. `wf.agent(..., { schema })` mounts a terminal `workflow_result` tool validated by `@earendil-works/pi-schema` and performs up to `2` `onYield` repair turns when the model yields plain text without calling `workflow_result` (verified by both a repair-then-succeed test and a >2-failure exhaustion test); `withWorktree()` creates an isolated Git worktree under `<repo>/.pi/worktrees/<runId>/<name>` bound to its own `ExecutionEnv` + OS sandbox and cleans it up; soft/hard USD and token budgets enforce limits from `docs["pi.usage"]`.
7. Durable `WorkflowTask` + `CheckpointDecisionSignal` + `reviewLoop` work end-to-end: calling `wf.run` / `wf.review_loop` from `repl_exec` returns a non-blocking `WorkflowHandle` immediately and injects the settled result into `_wf_results[run_id]` on a subsequent turn; `checkpoint(name, payload)` parks `WorkflowTask` until `CheckpointDecisionSignal` (`approve | reject | edit`) resumes it; `reviewLoop` executes developer -> shell gate -> reviewer feedback -> developer fix -> reviewer approve end-to-end with `fauxProvider`; `subagents.{run,list,inspect,steer,stop,retry}` lifecycle controls work.
8. All direct `@earendil-works/pi-durable` and `@earendil-works/pi-ai` imports remain strictly inside `packages/core/src/adapters/` (verified by `adapter-isolation.test.ts`), zero QuickJS dependencies exist, and `npm ci && npm run build && npm run typecheck && npm test` passes with zero errors across all packages (`core`, `guardrails`, `providers`, `repl`, `roles`, `workflows`, `cli`).
