# packages/roles — roles, skills, trust

## Purpose

Discovers roles and skills from the harness and project trees, parses their Markdown frontmatter, enforces project trust, and narrows tool capabilities per role.

## Ownership

`built-in.ts` (default role set incl. `scout`), `discovery.ts`, `skill-parser.ts`, `trust.ts` (`trusted-projects.json`), `selectors.ts`, `roles-extension.ts`, `types.ts`.

## Local Contracts

- Role frontmatter is validated with `lintRoleMarkdown`; a role that fails lint is unusable, not "fixed up" at load time.
- Capability ceilings are per-role and only ever narrow. A role asking for more than the harness allows is a configuration error.
- Project skills load only from trusted projects (`trust.ts`); trust is recorded per path, never inferred.
- Discovery order and precedence are contract: harness roles/skills, then trusted project roles/skills. Keep it stable so prompt caching and eval comparisons hold.

## Work Guidance

- Adding a built-in role means a role file, capability list, and a test in `roles.test.ts`; do not invent a selector for it.
- `scout` is the red-team reference role (see `scout-redteam.test.ts`); keep it read-mostly.

## Verification

- `npx vitest run packages/roles`.
- Oracle files `selectors.oracle.ts` and `skill-parser.oracle.ts` go through the gap check, not bare Vitest.

## Child DOX Index

No child docs.
