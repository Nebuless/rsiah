# Does HARSI's recursive improvement loop measure improvement?

**Scope:** HARSI changes guidance, skills and session state, not model weights. Better guidance for one model is a hypothesis about another, not evidence for it. This study isolates whether the harness can tell a useful edit from an ineffective one. It does not estimate model capability.

## Trace and experiment

`fast-loop.ts` can stage short notes at a turn boundary and keep rollback snapshots. `rsi-extension.ts` records friction. `rsi-optimize.ts` groups previous SIM outcomes by root cause, proposes candidates, probes edits on separate trees, applies content/integrity and score gates, checkpoints Tier 2, and logs its chosen edit. `canary.ts` can then observe scoped corrections/error spikes across sessions. Isolation, independent feedback and reversibility are different properties: a separate worktree does not make its score independent, and rollback does not establish that the original promotion was justified.

The important distinction is **which evaluator ran**. A host-supplied evaluator can return actual task outcomes. Without one, the original non-pruning fallback keeps cost constant, subtracts 0.1 from the baseline error rate (floor zero), and subtracts one turn (floor one). A case with only an ID/description is counted as passing; an empty suite gets a gate rate of one. On a fresh home, a neutral edit got ΔS `+0.0625` with the seed suite, an empty suite, an assertion-free case, and an always-true verifier. No model turn took place. With the default baseline, the score is exactly `0.25 × 0.1 + 0.15 × (1 / 4)`. The score formula did what it was asked; its inputs did not measure what they purported to measure.

### Reproduce the calibration

```sh
npx vitest run packages/rsi/test/measured-workflow.test.ts
```

The calibration creates clean temporary Git repos and invokes the real workflow engine (including probe checkout, promotion and SIM). The external verifier parses the submitted guidance card and checks the signature and example against independent fixture expectations. The three candidates use the same favorable predicted outcome. The neutral edit changes a summary only; the harmful edit substitutes a nonexistent function in a previously correct example; the repair restores a previously wrong example. The measured arm uses the two actual outcomes in place of the synthetic proxy.

| Edit (two profile labels per edit) | Original fallback | Measured workflow |
| --- | --- | --- |
| Neutral, both checks already passing | 2/2 promoted | 0/2 promoted |
| Harmful, one newly failing check | 2/2 promoted | 0/2 promoted |
| Repair, one newly passing check | 2/2 promoted | 2/2 promoted |

The repair moved from 1/2 to 2/2 checks passing; measured ΔS was `+0.225` with **zero** inferred changes to turns, cost or REPL errors. The label comparison checks that the implementation does not depend on a model family. These are three constructed cases, not independent draws from a task distribution. They do **not** establish a 100% real-world selection rate, or accuracy improvements on frontier or open-weight models. Extra controls cover duplicate/missing cases, mixed models, malformed counts, stale revisions and changes during evaluation.

## What the research supports

| Primary research | Implication for this harness | Limit |
| --- | --- | --- |
| [Reflexion, Shinn et al.](https://arxiv.org/abs/2303.11366) uses verbal feedback and episodic memory across trials. | The fast overlay and SIM are reasonable places to retain feedback; remember observed failures as well as the proposed explanation. | Storing a reflection is not evidence it helped on the next task. |
| [Self-Refine, Madaan et al.](https://arxiv.org/abs/2303.17651) reports improvements from iterative feedback on several tasks. [Huang et al.](https://arxiv.org/abs/2310.01798) find that intrinsic self-correction can fail or degrade reasoning without external feedback. | Let a model propose; let independent tests, fixtures or blinded graders judge. | The papers evaluate different tasks and models. Neither establishes a general self-improvement guarantee. |
| [DSPy, Khattab et al.](https://arxiv.org/abs/2310.03714) optimizes programs against task metrics for both proprietary and open models. [MIPRO, Opsahl-Ong et al.](https://arxiv.org/abs/2406.11695) explores task-grounded proposals and minibatch evaluation. | Compare changes **within** a pinned deployment and suite. Cheap development trials can screen candidates; keep separate held-out tasks for confirmation. | A better optimizer can also optimize a poor proxy. A repeatedly consulted promotion suite eventually becomes development data. |

## New measured path

On hosts without a measured suite, the existing fallback promotion policy is unchanged. Its SIM outcome now explicitly labels the proxy as a fallback estimate rather than an observed model improvement. A trusted host can install `createMeasuredRsiWorkflow(defaults, {reference, evaluate})` from `@harsi/rsi`, or pass `measuredRsi: {reference, evaluate}` to `bootLiveHarsiHost`. In the latter case `rsiOptimize`, `rsi_optimize` and `rsiOptimizeMeasured` all use measured evidence; invocation accepts only an optional `rootCauseId`. No model selects the reference or supplies scores as workflow arguments.

1. Collect a **reference batch** on the clean harness and workspace revisions. Use one externally checked result per case/replicate. Record actual totals (not guesses); zero cost is legitimate for a local model. Missing usage is not evidence of zero usage.
2. The trusted `evaluate(probe)` function runs the **same case IDs** with the same runner on `probe.harnessProbeDir` and `probe.workspaceProbeDir`, reads actual output, and returns a candidate batch. Treat the callback as host code: the workflow does not sandbox arbitrary JS. Use the normal sandbox for model/tool execution, bound calls and time, reset mutable state between cases, and do not expose grading data to the proposer. Use a new suite revision for changes to grading, model settings, tokenizer, toolchain, or fixtures. A provider alias that floats between model versions is not a pinned deployment.
3. Each batch carries `model`, `profile`, `suiteRevision`, `harnessHead`, `workspaceHead`, and `trials`. The revisions refer to the **base** of both arms; candidate edits are uncommitted in the probe. Each trial has `id`, `passed`, `replCalls`, `replErrors`, `turns`, `costUsd`, and `tokens`. Unique IDs may include a replicate seed. Mismatches or invalid values abort evaluation rather than turning missing cases into passes. The workflow checks the pinned suite's text assertions; the seed integrity case is handled by the existing integrity gate, not counted as a task win. Unsupported on-disk assertions are not silently skipped.
4. The score uses task-average cost and turns, and `sum(errors) / sum(calls)` for REPL reliability. Existing promotion gates still apply, including the separate token-savings path for pruning. Matched pass/fail transitions expose a repaired case and a newly broken case even when the headline pass rate looks unchanged. The workflow records a compact outcome in SIM and checks base revisions and evidence for the exact edit before applying it. Recollect the reference after promotion. The revision check is not a lock against concurrent external writers; run against dedicated clean repos.

**Read-only comparison**, no inference, no credentials and no edits:

```sh
npm run build
npm run --silent eval:rsi:compare -- reference.json candidate.json
```

Example batch shape (replace example revisions with actual full commit IDs):

```json
{
  "suiteRevision": "held-out-lookup/v1",
  "model": "custom.lab/my-coder@pinned-revision",
  "profile": "small",
  "harnessHead": "1111111111111111111111111111111111111111",
  "workspaceHead": "2222222222222222222222222222222222222222",
  "trials": [{"id":"lookup/seed-1","passed":true,"replCalls":2,"replErrors":0,"turns":3,"costUsd":0,"tokens":640}]
}
```

The command emits comparison data, not a promotion verdict; a successfully compared regression is still a successful **comparison** (exit zero). Aggregate `eval:rsi` scorecards are not raw trial batches. The [calibration test](../packages/rsi/test/measured-workflow.test.ts) is a working, unbilled registration and runner example.

## What to measure next

Select representative tasks in advance, including tasks that already pass. Pin one hosted deployment and one open-weight deployment. For **each** model, collect reference and candidate runs on the same inputs under the same profile, decoding settings, thinking budget and tool limits. Interleave arms or recollect the baseline when endpoints drift. Report fixes, regressions, failures/timeouts, tokens, cost, and elapsed time per task; keep failures in the denominator. Repeat noisy cases and estimate uncertainty over **tasks**, not individual turns. Keep a separate holdout and the post-promotion canary. The present score gate does not provide a confidence bound or prevent overfitting. Only those runs can establish whether a particular edit helps either model on real work.
