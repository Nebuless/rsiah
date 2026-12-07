# Phase 5 Decisions: Dual-Speed RSI, Canary Rollback, Autonomous Mode & `harsi replay`

1. **Exact Composite Score Formula ($\Delta S$):**
   - Implement `computeRsiScoreDelta(baseline, candidate)` using the exact Section 8.2 formula:
     `0.45 * (candidate.gatePass - baseline.gatePass) - 0.25 * (candidate.replErrorRate - baseline.replErrorRate) - 0.15 * ((candidate.turns - baseline.turns) / Math.max(baseline.turns, 1)) - 0.15 * ((candidate.cost - baseline.cost) / Math.max(baseline.cost, 1e-6))`
   - When `baseline.cost === 0 && candidate.cost === 0`, the cost term contributes `0` cleanly (avoiding division-by-zero or artificial distortion).

2. **Git-Backed Harness Commits & Auto-Revert:**
   - `<piHome>/harness/` is already initialized as a Git repo tagged `v1.0.0-seed` by `bootstrapHarsiHome()`.
   - `rsiOptimize` commits promoted Tier 1 (and checkpoint-approved Tier 2) diffs directly into `<piHome>/harness/` with structured commit trailers (`Harsi-RSI-Tier`, `Harsi-RSI-RootCause`, `Harsi-RSI-ScoreDelta`).
   - `CanaryMonitor` performs real `git revert --no-edit <commitSha>` on `<piHome>/harness/` on multi-session rollback and re-runs `verifyTier3Digests()` immediately afterwards.

3. **Real Worktree Isolation for `rsiOptimize` Probes & `harsi replay`:**
   - Reuse `@harsi/workflows`'s `withWorktree()` (and `git worktree add --detach` + cleanup) so both `rsiOptimize` probes and `harsi replay` execute inside genuine temporary Git worktrees without mutating the user's live working tree.

4. **Package Dependency Graph (Acyclic):**
   - `@harsi/rsi` depends on `@harsi/core`, `@harsi/guardrails`, `@harsi/providers`, `@harsi/repl`, `@harsi/roles`, `@harsi/workflows`, and `@harsi/memory`.
   - `@harsi/cli` depends on `@harsi/core`, `@harsi/guardrails`, `@harsi/providers`, `@harsi/repl`, `@harsi/roles`, `@harsi/memory`, and `@harsi/rsi` (for `harsi replay` and `harsi doctor`).
   - Add `packages/rsi/tsconfig.test.json` and wire it into root `package.json`'s `typecheck` script.

5. **Minor Phase 4 Follow-ups Included Cleanly:**
   - Document `[--engram-url <url>]` and `harsi replay` in `packages/cli/src/main.ts` help output.
   - Align `harness.upsert_prompt_note` argument key (`content` / `note`) cleanly across Python `harness.py` and TS `ContinualRsi` / `ReplExtension`.
