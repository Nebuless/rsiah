# python/ — sandboxed kernel worker

## Purpose

The `harsi-kernel` package (`python/harsi_kernel/`) is the process inside the sandbox. It hosts the persistent IPython REPL, exposes typed namespaces to the model, and speaks JSON-RPC to the Node supervisor. `python/tests/` holds the Python-side unit tests, including tool-description coverage.

## Ownership

`worker.py` (socket connect, HMAC handshake, request loop, interrupt), `snapshot.py` (cloudpickle + zstd state snapshots and spill), `rpc_client.py` (framed client transport), `validators.py` (pydantic arg models), `namespaces/` (one module per namespace plus `__init__.py` `build_namespaces`).

Namespaces: `fs`, `sh`, `mem`, `harness`, `roles`, `wf`, `subagents`, `goal`, `compact`, `refine`, `tools`, `mcp`, `media`.

## Local Contracts

- Protocol: 4-byte big-endian length prefix + JSON (`MAX_FRAME_BYTES` capped at 64 MiB), JSON-RPC 2.0 over the host-bound Unix socket. Keep framing and error handling compatible with the TypeScript REPL bridge. The HMAC session token arrives on **stdin**, never argv/env.
- The worker never reaches the network, credentials, or paths outside its mounts on its own: every capability is a host RPC call, and a host denial is final.
- `tools` namespace: permission-filtered catalog plus `<= 8`-line guidance cards; unknown tools return fuzzy suggestions (`get_close_matches`), never a guessed call.
- `subagents` namespace: `run(role, prompt, workspace="inherit", model, thinking_level, max_turns, max_cost_usd, timeout_ms, schema, wake_parent)` plus `wait(agent_ids, mode="all"|"any", timeout_ms)`, `diff`, `cleanup`, steer/stop/retry. `thinking_level` is `off|minimal|low|medium|high|xhigh`; budgets are `ge` bounded in the `StrictArgsModel` and forwarded to the host, which enforces them. Prefer `wait` over polling loops.
- Dependencies are pinned in `pyproject.toml`: `ipython >= 8.29`, `cloudpickle >= 3.1`, `pydantic >= 2.10`, `zstandard` only for Python < 3.14 (`compression.zstd` otherwise).
- `harsi_kernel.egg-info` / `__pycache__` are generated; never commit them.

## Work Guidance

- Python support is 3.12–3.14. Snapshot frames must stay RFC 8878-compatible across them.
- Args validation lives in `validators.py`; a namespace method's signature and its `StrictArgsModel` must agree.
- Additive namespace change: update `namespaces/__init__.py`, the guidance card in `tools.py`, and the host handler in `packages/repl` in one change.

## Verification

- `cd python && python -m unittest discover -s tests` (e.g. `test_tools_describe.py`).
- End-to-end through the real worker: `npx vitest run packages/repl` (`kernel-and-tools`, `sandbox-redteam`).

## Child DOX Index

No child docs.
