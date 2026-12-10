# packages/guardrails — safety policy

## Purpose

Decides what a harness change, a tool call, and scanned content are allowed to do. Pure functions over explicit inputs; no I/O policy of its own.

## Ownership

`tier-classifier.ts` (tier 1/2/3 harness diffs), `tool-guards.ts` (path/command guards), `sandbox.ts` (bwrap / seatbelt / docker arg building and probing), `scanner.ts` (content findings), `standing.ts`, `frontmatter.ts`.

## Local Contracts

- `classifyHarnessDiff` resolves mixed diffs to `max(tiers)`; tier 3 is hard-reject (`allowed = maxTier < 3`). Tier 1: prompt/memory/notes/overlay Markdown, SKILL.md bodies. Tier 2: frontmatter, skill code, config, workflows. Tier 3: immutable paths from the pin.
- `normalizeRelPath` rejects NUL, absolute POSIX/Windows paths, and `..` traversal. Never bypass it to "fix" a path.
- `guardToolPath` / `guardToolCommand` return `ToolGuardDecision`; callers must treat a non-allowed decision as final, never re-derive their own policy.
- Sandbox defaults are permissive only when explicitly told (`noSandbox`); "convenience" is not a reason to widen a profile.
- `scanContent` categories are part of the public contract; adding a category is a behavior change for memory, MCP, and REPL callers.

## Work Guidance

- Security rules here are not simplifiable: no narrowing of the protected set, no widening of allowed commands, no skipping validation at trust boundaries.
- These modules carry oracles (`scanner.oracle.ts`, `tier-classifier.oracle.ts`, `tool-guards.oracle.ts`). Follow the root oracles workflow; propose law changes, never adjust an oracle to fit code.

## Verification

- `npx vitest run packages/guardrails` for unit coverage.
- `npm run test:oracles`, then the gap check for each touched oracle file.
- `packages/repl/test/sandbox-redteam.test.ts` and `packages/roles/test/scout-redteam.test.ts` exercise these guards end to end.

## Child DOX Index

No child docs.
