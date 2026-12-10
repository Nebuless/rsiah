# specs/ — authoritative design documents

## Purpose

Holds the design specs the code is measured against (`harsi-agent-SPEC.md` and companions such as the TUI spec and phase decision records). Specs state intended behavior and invariants; code states current behavior.

## Ownership

A spec is owned by the area it describes (runtime invariants by `packages/core`+`packages/repl`, TUI by `packages/cli`, phase decisions by whoever made the decision).

## Local Contracts

- Specs carry a version and date in the header; a behavioral change updates both.
- Decision records (`phase-*-decisions.md`) are historical: correct them only to remove a contradiction with current reality, and say so in the entry.
- Component ownership tables in the spec must match the package map in `packages/AGENTS.md`.

## Work Guidance

- Propose a spec change with the code change when the code changes an invariant, not after.
- If code and spec disagree, treat it as a bug report against one of them; never silently pick one.

## Verification

- No automated check. Cross-read against `packages/AGENTS.md`, `README.md`, and the relevant package source after a change.

## Child DOX Index

No child docs.
