export interface BuiltinOrchestrationSkill {
  readonly slug: string;
  readonly filename: string;
  readonly content: string;
}

export const T3CODE_ORCHESTRATION_SKILL_MD = `---
name: t3code-orchestration
description: Built-in guide to T3 Code (pingdotgg/t3code) architecture, ACP v1/v2 protocol, git worktrees, permission modes, and running HARSI under T3 Code.
---

# T3 Code Orchestration Guide

T3 Code (\`pingdotgg/t3code\`) is an open-source control plane for running coding agents on your machine or server and controlling them from desktop, web (\`app.t3.codes\` / local \`t3\`), or mobile clients.

## Architecture

- **Event-Sourced Server**: A Node WebSocket server (\`t3\`) manages projects, threads, turns, and provider subprocesses on the host machine. All work runs locally on the server machine using your existing logins and API keys.
- **Projects & Git Worktrees**: Each project maps to one or more Git repositories. Threads can run in isolated Git worktrees so parallel agents never collide on the same working tree.
- **Provider Adapters & ACP**: Built-in providers (Claude Code, Codex, OpenCode, Pi, etc.) use native adapters, while any external agent connects through the **Agent Client Protocol (ACP)** over newline-delimited JSON-RPC 2.0 on stdin/stdout. T3 Code negotiates ACP v2 preview when supported and automatically falls back to ACP v1.

## ACP Lifecycle with HARSI

1. **Startup**: T3 Code spawns \`harsi acp\` as a subprocess (configured under **Settings -> Providers -> Add provider -> Show more -> Local ACP command** with command \`harsi\` and literal arg \`acp\`).
2. **Initialize**: Client calls \`initialize\` to negotiate \`protocolVersion\`, exchange capabilities (\`loadSession\`, \`sessionCapabilities.list\`), and inspect \`authMethods\`.
3. **Session Setup**: Client calls \`session/new\` (binding \`cwd\`) or \`session/list\` + \`session/load\` to import native HARSI sessions. HARSI returns available roles as \`modes\`, models in \`models\`, and emits \`available_commands_update\` so HARSI slash commands appear under \`/\` and \`$\`-prefixed skills appear in the \`$\` skill menu.
4. **Prompt Turns**: Client sends \`session/prompt\`. HARSI streams \`session/update\` notifications (\`agent_message_chunk\`, \`agent_thought_chunk\`, \`tool_call\`, \`tool_call_update\`, \`usage_update\`) and returns \`{ stopReason: "end_turn" | "cancelled" }\`.
5. **Cancellation**: Client sends \`session/cancel\` to abort the active HARSI run cleanly.

## Permissions & Checkpoints

When HARSI reaches a Tier-2 or tool approval checkpoint, it sends \`session/request_permission\` to T3 Code. T3 Code resolves it according to the thread's permission mode:
- **Supervised**: Prompts the user in chat before approving.
- **Auto-accept edits**: Auto-approves workspace file edits; asks for shell/external actions.
- **Auto / Full access**: Approves automatically.

T3 Code file checkpoints restore workspace files locally; because ACP agents do not natively rewind wire state, T3 Code starts a fresh session carrying kept history on rollback.

## Operating Guidelines Inside T3 Code

- Never write non-JSON logs to \`stdout\` during \`harsi acp\`; route all diagnostics to \`stderr\`.
- Respect the thread's assigned \`cwd\` (often a dedicated Git worktree); avoid mutating sibling worktrees.
- Run \`harsi integrations t3code\` to print the exact Local ACP command configuration and verify readiness.
`;

export const HERDR_ORCHESTRATION_SKILL_MD = `---
name: herdr-orchestration
description: Built-in guide to Herdr Core (hc), Herdr App, and Herdr TUI orchestration, OSC 7501 status reporting, multi-agent terminal delegation, and workspace labels.
---

# Herdr Core, Herdr App & Herdr TUI Orchestration Guide

The Herdr ecosystem separates persistent terminal execution from UI presentation across three interoperable layers:

## 1. Herdr Core (\`hc\`) — Persistent Terminal Daemon

\`herdr-core\` (\`hc\`) runs programs and coding agents inside persistent PTYs that survive UI restarts, detach/attach cycles, and upgrades.
- **Core draws nothing and guesses nothing**: It exposes an OpenRPC socket API (plus \`hc connect\` over SSH) and the \`hc\` CLI.
- **Environment variables inherited by child agents**:
  - \`HC_SESSION\`: Active core session name (defaults to \`default\`).
  - \`HC_TERMINAL_ID\`: This agent's terminal ID (e.g., \`t7\`).
  - \`HC_TERMINAL_SOCKET\` / \`HC_SCOPE\`: Socket and scope metadata for the current terminal.
- **Essential \`hc\` commands** (add \`--json\` for structured output; \`hc --skill\` prints the installed daemon manual):
  - \`hc run --bg --name <name> <cmd> [args...]\`: Start a background helper terminal.
  - \`hc ls [--all] [--json]\`: List active (or finished) terminals and their reported states.
  - \`hc send <target> <text>\`: Paste text into a terminal and press Enter (always submits; messages arrive prefixed with \`<hc ...>\`).
  - \`hc wait <target>\`: Block until the target finishes or fails (always inspect status after \`wait\`, never assume exit 0 means success).
  - \`hc read --lines 60 <target>\`: Read a terminal's screen and scrollback history.
  - \`hc interrupt <target>\` / \`hc kill <target>\`: Stop a turn or terminate a helper.
  - \`hc machine ls\` / \`hc run --on <machine>\`: Orchestrate terminals across remote SSH hosts.
- **Child-to-parent handoff**: Pass \`hc send $HC_TERMINAL_ID "<summary>"\` in delegated prompts so helper agents report back when finished.

## 2. OSC 7501 — Program Status Protocol

Herdr Core and Herdr App read agent state exclusively from **OSC 7501** escape sequences written to the PTY:
\`ESC ] 7501 ; state=<state>:app=harsi[:kind=<kind>][:msg=<base64>] ESC \\\\\`
- **States**: \`idle\`, \`working\`, \`blocked\` (\`kind=permission|question|auth\`), \`done\`, \`error\`, \`clear\`.
- \`msg\` is a single human-readable line encoded as standard Base64 (metadata only: role/model/context/checkpoint title—never secrets or raw prompts).
- Set \`HARSI_DISABLE_PROGRAM_STATUS=1\` to opt out.

## 3. Herdr App & Herdr TUI (\`herdr-app\`, \`herdr-tui\`, \`hc-tui\`)

- **Herdr App**: Desktop GUI built on \`herdr-core\` + \`libghostty\`. It projects any \`hc\` terminal carrying a non-empty \`herdr.space\` (and \`herdr.tab\`) label into its window; unlabeled terminals stay headless background workers. Custom JS mods in \`~/.config/herdr-app\` can read \`report.msg\` to render model/cost/context badges.
- **Herdr TUI (\`herdr-tui\` / \`hc-tui\`)**:
  - \`hc-tui\` is a TUI client for \`herdr-core\` that shares spaces/tabs with Herdr App and reads OSC 7501 status.
  - Legacy \`herdr-tui\` (Herdr 1) uses its own multiplexer socket (\`HERDR_SOCKET\`, \`HERDR_PANE_ID\`) with \`pane.report_agent\` calls and window-title/screen heuristics. HARSI supports both OSC 7501 and legacy \`HERDR_SOCKET\` reporting automatically.
- **Templates**: Install a HARSI template at \`~/.config/herdr-core/templates/harsi.md\` via \`harsi integrations herdr --install-template\`.
`;

export const BUILTIN_ORCHESTRATION_SKILLS: readonly BuiltinOrchestrationSkill[] = [
  {
    slug: "t3code-orchestration",
    filename: "SKILL.md",
    content: T3CODE_ORCHESTRATION_SKILL_MD,
  },
  {
    slug: "herdr-orchestration",
    filename: "SKILL.md",
    content: HERDR_ORCHESTRATION_SKILL_MD,
  },
];
