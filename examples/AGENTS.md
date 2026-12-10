# examples/ — worked runs

## Purpose

Keeps recorded RSI runs (`examples/rsi-harness/run-*`) with their harnesses, skills, tools, and summaries so evaluation results can be re-read and, where possible, reproduced.

## Ownership

Each run directory owns its own files; `examples/rsi-harness/README.md` explains how a run is laid out.

## Local Contracts

- Run artifacts are evidence: do not edit a past run's outputs to make a result look better. Add a new run instead.
- Any executable helper (`tools/*.py`) must stay inert and self-contained; a run must never depend on the developer's machine state.
- These files are not part of the build; nothing in `packages/` may import from `examples/`.

## Work Guidance

- New run: follow the existing layout (per-arm `skills/` + `tools/`, plus `SUMMARY.md`).
- Keep `SUMMARY.md` factual: model, profile, arm, gate pass rate, REPL errors first.

## Verification

- No automated check. Sanity-run any helper script directly (`python tools/<name>.py`) before recording it.

## Child DOX Index

No child docs. Each `run-*` directory is data, not a DOX boundary.
