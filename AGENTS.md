# Agent instructions

<!-- ezxboard:bootstrap:start -->

## ezxboard Orchestration

- This project is connected to **ezxboard** (`harsi` at `https://ezxboard.apps.tech4x.org`, orchestration `schemaVersion: 3`).
- On session startup in **T3 Code**, read `.ezxboard/config.json` and `.ezxboard/AGENT.md`, then run `ezxboard doctor --json` (or `ezxboard webhook verify --json`) and check `list_scheduled_tasks` to verify the `t3-code` webhook has no drift.
- Coordinate ticket work via `ezxboard inbox --json` (using `wip` & `dispatchHint`), `ezxboard ticket claim <KEY> --assignee t3-agent`, `ezxboard ticket ask <KEY> "<question>"`, `ezxboard ticket heartbeat <KEY> --assignee t3-agent`, `ezxboard ticket comment <KEY> "..."`, and `ezxboard ticket update <KEY> --status in_review|done --if-assigned-to t3-agent` (use `in_review` only while a PR awaits review/merge; move to `done` once merged/shipped).
- Use `--blocked-by <KEY,...>` for dependencies, `--dedupe-key <key>` for idempotent intake, and `--no-dispatch` when batch-creating sub-tickets.
- In the bound T3 Code dispatcher thread, keep the thread thin and delegate coding tickets into isolated worktrees via `delegate_task({ isolation: "worktree", mode: "async" })` using branch `ezxb/<KEY>-<slug>`.
<!-- ezxboard:bootstrap:end -->

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint: not available here (`@typescript-eslint/parser` does not yet support TypeScript 7.0.2).
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them).
- Oracle files: `packages/*/test/**/*.oracle.ts`. Gap check: `npx oracle-gaps --package packages/<pkg> --config vitest.oracle.config.ts --source src/<file>.ts --seed <n>`.

<!-- END @tanstack/oracles -->

# DOX framework

- DOX is highly performant AGENTS.md hierarchy installed here
- Agent must follow DOX instructions across any edits

## Core Contract

- AGENTS.md files are binding work contracts for their subtrees
- Work products, source materials, instructions, records, assets, and durable docs must stay understandable from the nearest applicable AGENTS.md plus every parent AGENTS.md above it

## Read Before Editing

1. Read the root AGENTS.md
2. Identify every file or folder you expect to touch
3. Walk from the repository root to each target path
4. Read every AGENTS.md found along each route
5. If a parent AGENTS.md lists a child AGENTS.md whose scope contains the path, read that child and continue from there
6. Use the nearest AGENTS.md as the local contract and parent docs for repo-wide rules
7. If docs conflict, the closer doc controls local work details, but no child doc may weaken DOX

Do not rely on memory. Re-read the applicable DOX chain in the current session before editing.

## Update After Editing

Every meaningful change requires a DOX pass before the task is done.

Update the closest owning AGENTS.md when a change affects:

- purpose, scope, ownership, or responsibilities
- durable structure, contracts, workflows, or operating rules
- required inputs, outputs, permissions, constraints, side effects, or artifacts
- user preferences about behavior, communication, process, organization, or quality
- AGENTS.md creation, deletion, move, rename, or index contents

Update parent docs when parent-level structure, ownership, workflow, or child index changes. Update child docs when parent changes alter local rules. Remove stale or contradictory text immediately. Small edits that do not change behavior or contracts may leave docs unchanged, but the DOX pass still must happen.

## Hierarchy

- Root AGENTS.md is the DOX rail: project-wide instructions, global preferences, durable workflow rules, and the top-level Child DOX Index
- Child AGENTS.md files own domain-specific instructions and their own Child DOX Index
- Each parent explains what its direct children cover and what stays owned by the parent
- The closer a doc is to the work, the more specific and practical it must be

## Child Doc Shape

- Create a child AGENTS.md when a folder becomes a durable boundary with its own purpose, rules, responsibilities, workflow, materials, or quality standards
- Work Guidance must reflect the current standards of the project or user instructions; if there are no specific standards or instructions yet, leave it empty
- Verification must reflect an existing check; if no verification framework exists yet, leave it empty and update it when one exists

Default section order:
- Purpose
- Ownership
- Local Contracts
- Work Guidance
- Verification
- Child DOX Index

## Style

- Keep docs concise, current, and operational
- Document stable contracts, not diary entries
- Put broad rules in parent docs and concrete details in child docs
- Prefer direct bullets with explicit names
- Do not duplicate rules across many files unless each scope needs a local version
- Delete stale notes instead of explaining history
- Trim obvious statements, repeated rules, misplaced detail, and warnings for risks that no longer exist

## Closeout

1. Re-check changed paths against the DOX chain
2. Update nearest owning docs and any affected parents or children
3. Refresh every affected Child DOX Index
4. Remove stale or contradictory text
5. Run existing verification when relevant
6. Report any docs intentionally left unchanged and why

## Repository Map (parent-owned)

- `packages/` — nine `@harsi/*` TypeScript workspaces (core, guardrails, providers, roles, repl, workflows, memory, rsi, cli). Details: `packages/AGENTS.md`.
- `python/` — sandboxed `harsi-kernel` worker and namespaces. Details: `python/AGENTS.md`.
- `specs/` — agent/TUI specs and phase decision records. Details: `specs/AGENTS.md`.
- `examples/` — recorded RSI runs. Details: `examples/AGENTS.md`.
- Root files: `README.md` (setup/runtime/eval), `tsconfig.base.json` + `tsconfig.json` (project references), `vitest.config.ts` / `vitest.oracle.config.ts` (aliases + oracle include), `package.json` (root scripts).
- Owned here, not by children: monorepo toolchain policy (Node >= 22.19.0, TypeScript 7.0.2, Vitest 5.1.2), root scripts and project-reference graph, ezxboard orchestration config, and this DOX rail.

## User Preferences

- Communication: chisle mode — terse, high signal; decisive facts kept, filler cut. Code first, then at most a few short lines.
- Durable behavior changes requested by the user are recorded in this section or in the nearest child `AGENTS.md`.

## Child DOX Index

- `packages/AGENTS.md` — workspace map, barrel exports, project-reference and test/oracle conventions for all nine packages. In turn covers `packages/{core,guardrails,providers,roles,repl,workflows,memory,rsi,cli}/AGENTS.md`.
- `python/AGENTS.md` — kernel worker protocol, namespaces, validators, Python 3.12–3.14 support window.
- `specs/AGENTS.md` — spec and decision-record rules.
- `examples/AGENTS.md` — recorded RSI run layout and evidence rules.

Not indexed as DOX boundaries: `.agents/skills/` (installed skill packs), `.ezxboard/` (orchestration config, described by `.ezxboard/AGENT.md`), `node_modules/`, `dist/`.
