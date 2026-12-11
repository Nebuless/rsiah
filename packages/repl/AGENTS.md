# packages/repl — Python REPL host side

## Purpose

Owns the single live agent tool (`repl_exec`): prompt assembly and model profiles, supervision of the sandboxed Python worker, host-side RPC handlers for every Python namespace, MCP bridging, venv provisioning, and the spilled-output/ snapshot lifecycle.

## Ownership

`supervisor.ts` (worker lifecycle + JSON-RPC), `prompt-assembly.ts`, `model-profile.ts`, `repl-extension.ts`, `guidance.ts`, `mcp-bridge.ts`, `venv.ts`, `extended-coding-tools.ts`. The Python half lives in `python/harsi_kernel/` and has its own doc.

## Local Contracts

- Transport: Unix socket at `<piHome>/run/repl-<safeId>-<pid>.sock` (path length bounded, falls back to `/tmp/harsi-repl-<hash>.sock`), 4-byte big-endian length prefix + JSON frames, HMAC-authenticated JSON-RPC 2.0. The socket is bound before `bwrap` starts and bind-mounted into the sandbox.
- The session token reaches the worker on stdin, never argv or env.
- `SECTION_4_1_ORDER`, `PromptSectionName`, and `buildReplPrimer` define prompt shape. Section order and names are observable via `previewContext`; changing them is a contract change (profiles, evals, cache behavior).
- Profiles `small`/`frontier` change primer and REPL ergonomics only — never permissions.
- Host RPC handlers are the only place Python namespaces can reach the filesystem, guardrails, memory, workflows, or subagents; every handler keeps the guard decision it was given.
- `configure` carries `wfResults` and `subagentResults` maps; both are merged incrementally (patch wins) and re-sent whenever either is present. `subagents.run|wait|diff|cleanup` guidance cards in `guidance.ts` must match the Python signatures exactly.
- System paths (`/`, `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`) stay protected by `isSystemPrefix`.
- `ensureKernelVenv` prefers `uv`, falls back to `python3 -m venv` + `pip`, and keys the venv on `computeKernelSourceHash`.

## Work Guidance

- Prompt, guidance, and profile changes are measurable: use the RSI eval harness rather than intuition.
- Never widen the worker's mounts, network access, or timeouts to make a test pass.
- Changing a namespace or RPC method means updating `python/harsi_kernel` in the same change.

## Verification

- `npx vitest run packages/repl` (kernel-and-tools, sandbox-redteam, mcp, media, small-model-guardrails, fork-and-gc, ergonomics-and-cache, durable-state-50turns).
- `prompt-and-profile.oracle.ts` runs only through the gap check.

## Child DOX Index

No child docs here; the Python worker is documented by `python/AGENTS.md`.
