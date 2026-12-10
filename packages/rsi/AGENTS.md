# packages/rsi — self-improvement loop

## Purpose

Scores, proposes, applies, and rolls back harness improvements: the fast (Tier-1 overlay) loop, the `rsiOptimize` workflow, canary monitoring, SIM records, and the evaluation harness that compares model/profile arms.

## Ownership

`fast-loop.ts`, `rsi-optimize.ts`, `canary.ts`, `sim-store.ts`, `autonomous.ts`, `rsi-extension.ts`, `host-client-impl.ts` (implements `HarsiHostClient` from `@harsi/core`), `eval-runner.ts`, `eval-cli.ts`.

## Local Contracts

- Fast loop overlay is capped at `MAX_TIER1_OVERLAY_CHARS = 1_200` total; only Tier-1 paths may be edited, one overlay key per note.
- `RSI_OPTIMIZE_WORKFLOW_NAME = "rsiOptimize"`; scoring uses `computeRsiScoreDelta`, pruning uses `proposePruningCandidates`. Any promotion must be revertible.
- Canary defaults are contract: window 20 turns, min 15 turns, min 2 sessions, error-spike 0.15, targeted-correction threshold 3. Roll back on a breach; do not raise a threshold to keep a candidate.
- Eval arms share one override; reports record the requested profile. Faux runs (`--faux`) prove plumbing only, never model quality.
- Tier-3 paths are out of scope for RSI by construction — the pin, not the loop, decides.

## Work Guidance

- Compare gate pass rate and REPL errors before turns, tokens/task, or cost; state which arm was stripped in ablation runs.
- `host-client-impl.ts` is the CLI's backend surface: changing a method changes the TUI contract, so update `packages/core/src/host-client.ts` together.

## Verification

- `npx vitest run packages/rsi` (lifecycle, canary/score, optimize, sim/fast-loop, eval-runner, host-client task graph, skills discovery).
- Oracles `agent-session-lifecycle`, `rsi-canary-and-score` through the gap check.
- `npm run eval:rsi -- --faux --profile small --ablate --json` for end-to-end plumbing.

## Child DOX Index

No child docs.
