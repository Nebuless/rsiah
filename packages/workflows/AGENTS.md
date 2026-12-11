# packages/workflows — deterministic workflow engine

## Purpose

Runs multi-step agent workflows with a replayable journal, budget enforcement, worktree isolation, durable child subagents, and review loops. Same inputs must produce the same step sequence.

## Ownership

`engine.ts` (`WorkflowsEngine`, task states, checkpoint decisions, subagent records), `journal.ts` (SQLite journal + `canonicalJsonStringify`), `budgets.ts`, `agent-runner.ts` (per-agent run + budgets), `worktree.ts`, `review-loop.ts`, `types.ts`.

## Local Contracts

- Journal records are canonical: JSON is serialized with sorted keys (`canonicalJsonStringify`). Divergent replay throws `DivergentWorkflowReplayError` instead of guessing.
- Budgets are enforced in the engine, not by callers; a workflow that cannot afford a step fails, it does not silently skip.
- Worktrees are created per agent run and cleaned via `worktree.ts`; never run two writers in one checkout.
- The engine stays deterministic and side-effect free except through injected ports, so replay tests hold.
- Agent budgets are enforced per run in `agent-runner.ts`: `maxTurns`, `maxCostUsd` (throws once cost exceeds it), and `timeoutMs` (races `waitForIdle`, aborts the conversation, throws `Agent timed out after <n>ms`). `thinkingLevel` is passed through, never upgraded.
- Subagent workspace modes are `inherit` | `share` | `branch`; only `branch` has a worktree + throwaway branch, and `SubagentDiffResult` reports `diff`/`changedFiles` for it. `subagents.wait` returns `SubagentWaitResult { mode: "all" | "any", timedOut, completed, pending, results }` — waiting replaces polling.
- Parent wakeups (`wakeParent`) deliver into the parent's `_subagent_results`; a child never writes to the parent's conversation directly.

## Work Guidance

- New workflow: add a typed task definition and register a factory (`createXWorkflow`); do not inline a new engine path.
- When a step's shape changes, bump replay compatibility and say so — old journals must still replay or fail loudly.

## Verification

- `npx vitest run packages/workflows` (`workflow-primitives`, `journal-replay`, `durable-workflow-e2e`).
- `journal.oracle.ts` through the gap check.

## Child DOX Index

No child docs.
