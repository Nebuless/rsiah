# T3 Code Integration (`pingdotgg/t3code`)

HARSI integrates with **T3 Code** via the **Agent Client Protocol (ACP)** over newline-delimited JSON-RPC 2.0 on `stdin`/`stdout`.

## How T3 Code Works

- T3 Code runs a local Node WebSocket control-plane server (`t3`) on the machine hosting your repositories and coding agents.
- Desktop, web (`app.t3.codes`), and mobile clients connect to that server to manage projects, threads (optionally backed by isolated Git worktrees), turns, and checkpoints.
- External agents are spawned as subprocesses speaking ACP (T3 Code negotiates ACP v2 preview when supported and falls back to ACP v1 automatically).

## Connecting HARSI to T3 Code

1. Open **Settings -> Providers -> Add provider -> Show more -> Local ACP command**.
2. Configure:
   - **Display name**: `HARSI`
   - **Command**: `harsi` (or the absolute path to your `harsi` binary)
   - **Arguments** (one per row, no shell expansion): `acp`
3. Add provider API keys (e.g., `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `SYNTHETIC_API_KEY`) in the instance Environment settings or authenticate locally via `harsi auth status`.

## Built-In Agent Instructions

`bootstrapHarsiHome` automatically seeds `<piHome>/harness/skills/t3code-orchestration/SKILL.md` so HARSI understands T3 Code's architecture, worktrees, ACP lifecycle, and permission modes. Invoke `/skill:t3code-orchestration` (or `$t3code-orchestration` in T3 Code) to load it on demand.
