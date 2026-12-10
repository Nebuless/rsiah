# packages/workflows — deterministic workflow engine

## Purpose

Runs multi-step agent workflows with a replayable journal, budget enforcement, worktree isolation, and review loops. Same inputs must produce the same step sequence.

## Ownership

`engine.ts` (`WorkflowsEngine`, task states, checkpoint decisions), `journal.ts` (SQLite journal + `canonicalJsonStringify`), `budgets.ts`, `agent-runner.ts`, `worktree.ts`, `review-loop.ts`, `types.ts`.

## Local Contracts

- Journal records are canonical: JSON is serialized with sorted keys (`canonicalJsonStringify`). Divergent replay throws `DivergentWorkflowReplayError` instead of guessing.
- Budgets are enforced in the engine, not by callers; a workflow that cannot afford a step fails, it does not silently skip.
- Worktrees are created per agent run and cleaned via `worktree.ts`; never run two writers in one checkout.
- The engine stays deterministic and side-effect free except through injected ports, so replay tests hold.

## Work Guidance

- New workflow: add a typed task definition and register a factory (`createXWorkflow`); do not inline a new engine path.
- When a step's shape changes, bump replay compatibility and say so — old journals must still replay or fail loudly.

## Verification

- `npx vitest run packages/workflows` (`workflow-primitives`, `journal-replay`, `durable-workflow-e2e`).
- `journal.oracle.ts` through the gap check.

## Child DOX Index

No child docs.
