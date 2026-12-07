# Phase 2 Decisions: Sandboxed Python REPL & Small-Model Ergonomics

1. **Host-Owned Unix Socket + `bwrap` Mount Order:**
   - The Node.js supervisor creates and binds `<piHome>/run/repl-<convId>.sock` (`0600`) **before** launching `bwrap`, so `buildBwrapArgs({ replSocketPath })` can `--bind` the live socket path directly into the sandboxed child. Because filesystem-path `AF_UNIX` sockets resolve via the mount namespace, IPC works even when `--unshare-net` is active.
   - `worker.py` connects to the socket, reads the 32-byte `sessionToken` from stdin (never CLI args or env vars), and completes an HMAC-SHA256 mutual challenge/response handshake before entering the JSON-RPC 2.0 loop.

2. **Python 3.12–3.14 Compatibility for zstd Compression:**
   - Host environment runs Python `3.14.8` with `uv` installed and stdlib `compression.zstd` available.
   - `python/harsi_kernel/pyproject.toml` declares `ipython>=8.29`, `cloudpickle>=3.1`, `pydantic>=2.10`, and `zstandard>=0.23; python_version < '3.14'`. `snapshot.py` uses `zstandard` when present and `compression.zstd` on Python `>= 3.14`, producing standard RFC 8878 Zstandard frames interoperable across Python 3.12–3.14.

3. **Venv Provisioning Strategy:**
   - Prefer `uv venv` + `uv pip install` when `uv` is available on `PATH` (fast, deterministic, works even when system `pip` is absent as on this host), with fallback to `python3 -m venv` + `pip` when `uv` is absent.
   - For tests, a shared cached test venv (or fast `uv` venv creation with package install) avoids slow repeated downloads while keeping each test's `piHome`, socket, workspace, and snapshots completely isolated.

4. **Pi Durable Adapter Boundary:**
   - Any additional re-exports from `@earendil-works/pi-durable` or `@earendil-works/pi-durable/tools` needed by `packages/repl` (e.g., `defineTool`, `defineExtension`, `section`, built-in `read`/`bash` helpers) MUST be exported through `packages/core/src/adapters/` so `adapter-isolation.test.ts` remains 100% green.

5. **Typechecking All Test Suites:**
   - `packages/repl` must include `tsconfig.test.json` wired into root `package.json`'s `typecheck` script so both source and test TypeScript files are typechecked strictly with zero `as any` or `@ts-ignore`/`@ts-expect-error`.
