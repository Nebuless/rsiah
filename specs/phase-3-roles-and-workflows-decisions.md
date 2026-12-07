# Phase 3 Decisions: Roles & Single-Runtime Workflows

1. **Zero QuickJS — Native TS + Python Inline Only:**
   - All workflow definitions and combinators run directly in TypeScript (`@harsi/workflows`) and are invoked from Python REPL cells (`wf.*` namespaces) over the Phase 2 HMAC Unix-socket RPC bridge. No QuickJS or embedded JS sandbox package is added.

2. **Node Built-In SQLite for `wf_runs` / `wf_steps`:**
   - Use Node's built-in `node:sqlite` (`DatabaseSync`) — already verified available on Node `26.13.1` (Node `>= 22.19.0`) and zero native compilation overhead — with `PRAGMA journal_mode = WAL` and `PRAGMA foreign_keys = ON`.
   - Use canonical JSON serialization (sorted object keys recursively) before SHA-256 hashing `input_digest` so identical object inputs with different key ordering never cause false `DivergentWorkflowReplayError`.

3. **Non-Blocking REPL Semantics & `_wf_results` Injection:**
   - Update `python/harsi_kernel/worker.py`'s `_handle_configure` to accept `wfResults` (merging into user globals `_wf_results`) and align `wf.checkpoint` parameter naming (`name` with backwards-compatible `label` alias) between `python/harsi_kernel/namespaces/wf.py` and `packages/workflows`.

4. **Trusted Project Store for Project-Local Role & Skill Overrides:**
   - `<repo>/.pi/harness/roles/*.md` and `<repo>/.pi/harness/skills/*/SKILL.md` are loaded ONLY when the resolved canonical repo path is listed as trusted in `<piHome>/trusted-projects.json`. Untrusted repos fall back cleanly to global `<piHome>/harness/` and built-in roles.

5. **Package Dependency Graph (Acyclic):**
   - `@harsi/guardrails` (leaf) -> `@harsi/core` -> `@harsi/roles`, `@harsi/repl` -> `@harsi/workflows` -> `@harsi/cli`.
   - Add `tsconfig.test.json` to both `packages/roles` and `packages/workflows` and wire them into root `package.json`'s `typecheck` script.
