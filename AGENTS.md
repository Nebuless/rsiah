# Agent instructions

<!-- ezxboard:bootstrap:start -->

## ezxboard Orchestration

- This project is connected to **ezxboard** (`harsi` at `https://ezxboard.apps.tech4x.org`, orchestration `schemaVersion: 3`).
- On session startup in **T3 Code**, read `.ezxboard/config.json` and `.ezxboard/AGENT.md`, then run `ezxboard doctor --json` (or `ezxboard webhook verify --json`) and check `list_scheduled_tasks` to verify the `t3-code` webhook has no drift.
- Coordinate ticket work via `ezxboard inbox --json` (using `wip` & `dispatchHint`), `ezxboard ticket claim <KEY> --assignee t3-agent`, `ezxboard ticket ask <KEY> "<question>"`, `ezxboard ticket heartbeat <KEY> --assignee t3-agent`, `ezxboard ticket comment <KEY> "..."`, and `ezxboard ticket update <KEY> --status in_review|done --if-assigned-to t3-agent` (use `in_review` only while a PR awaits review/merge; move to `done` once merged/shipped).
- Use `--blocked-by <KEY,...>` for dependencies, `--dedupe-key <key>` for idempotent intake, and `--no-dispatch` when batch-creating sub-tickets.
- In the bound T3 Code dispatcher thread, keep the thread thin and delegate coding tickets into isolated worktrees via `delegate_task({ isolation: "worktree", mode: "async" })` using branch `ezxb/<KEY>-<slug>`.
<!-- ezxboard:bootstrap:end -->
