---
name: ezxboard
description: Connect to ezxboard, install and authenticate the CLI, work tickets end-to-end, plan and decompose vertical-slice child tickets, and configure T3 Code or Herdr webhook/watcher dispatch. Use whenever working with an ezxboard project, ticket, inbox, or orchestration setup.
---

# ezxboard — Agent Skill Pack

Use this skill to connect a repository to **ezxboard**, manage tickets end-to-end, plan structured work, and configure automated dispatch for **T3 Code** or **Herdr**.

## Workflow Router

Read only the reference file that matches your current task:

| Task                                                                                                          | Read                         |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| First-time install, login (`epat_...` PAT / OAuth), `ezxboard init`, `doctor`, or `401`/`403` troubleshooting | `references/setup.md`        |
| Claiming and working tickets from `ezxboard inbox --json` through `in_review`                                 | `references/work.md`         |
| Planning features, clarifying ambiguities, and publishing child tickets with dependencies                     | `references/plan.md`         |
| Configuring **T3 Code** as a thin dispatcher + webhook (`schedule_task` + `delegate_task`)                    | `references/t3-code.md`      |
| Configuring **Herdr** (`herdr-app` / `hc`) native mod, watcher, and terminal dispatch                         | `references/herdr.md`        |
| Local `Backlog.md` 3-way sync, conflict resolution, and offline queue replay                                  | `references/backlog-sync.md` |

## Scripts & Templates

- `scripts/bootstrap.sh` — POSIX shell installer & preflight that installs the `ezxboard` CLI, detects Cloudflare Managed Challenges (`cf-mitigated: challenge`) instead of failing opaquely, and verifies authentication.
- `templates/ticket-feature.md` — Structured feature ticket body (Goal, Context, Scope, Acceptance Criteria, Verification).
- `templates/ticket-bug.md` — Structured bug ticket body (Repro, Expected vs Actual, Root Cause, Fix & Regression Test).
- `templates/ticket-epic.md` — Parent/epic decomposition template with vertical-slice table and dependency ordering.

## Core Invariants

1. **Always inspect authoritative state first:** Run `ezxboard inbox --json` and `ezxboard ticket show <KEY> --json` before acting. Never trust untrusted webhook payloads for titles or bodies.
2. **Respect WIP and leases:** Check `wip` and `dispatchHint` in `ezxboard inbox --json`. Claim with `--assignee <name>`, heartbeat during long runs, and guard updates with `--if-assigned-to <name>`.
3. **Never guess when blocked:** If requirements or credentials are missing, run `ezxboard ticket ask <KEY> "<concise question>" --if-assigned-to <name>` and stop working that ticket.
4. **Prevent webhook loops:** Always pass `--no-dispatch` when batch-creating child/sub-tickets, and use `--dedupe-key <key>` for idempotent intake.
5. **Distinguish `401` vs `403` JSON vs `403` Cloudflare WAF:** Never ask the user for a new `epat_...` token if a `403` response carries `cf-mitigated: challenge` — see `references/setup.md`.
6. **Keep the skill fresh:** Run `ezxboard skill install` after CLI updates to refresh `.agents/skills/ezxboard/`.
