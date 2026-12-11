# Herdr Core, Herdr App & Herdr TUI Integration

HARSI supports all three layers of the Herdr ecosystem:

- **Herdr Core (`hc`)**: Persistent PTY daemon with OpenRPC socket / SSH (`hc connect`) control and multi-agent delegation (`hc run`, `hc send`, `hc wait`, `hc read`, `hc ls`).
- **Herdr App (`herdr-app`)**: Desktop GUI built on `herdr-core` + `libghostty`. Terminals carrying `herdr.space` / `herdr.tab` labels project into the window; unlabeled terminals remain headless background workers.
- **Herdr TUI (`hc-tui` & legacy `herdr-tui`)**: Terminal clients for Herdr Core (`hc-tui`) and the legacy Herdr 1 multiplexer (`HERDR_SOCKET`).

## Program Status Protocol (OSC 7501)

Herdr Core and Herdr App read agent state exclusively from **OSC 7501** sequences written to stdout/PTY:

```text
ESC ] 7501 ; state=<idle|working|blocked|done|error|clear>:app=harsi[:kind=<permission|question|auth>][:msg=<base64>] ESC \
```

- Set `HARSI_DISABLE_PROGRAM_STATUS=1` to disable OSC 7501 reporting.
- When running inside legacy `herdr-tui` (`HERDR_SOCKET` set), HARSI also bridges state updates to the legacy socket/title channel.

## Built-In Agent Instructions

`bootstrapHarsiHome` automatically seeds `<piHome>/harness/skills/herdr-orchestration/SKILL.md` so HARSI understands `hc` commands, OSC 7501, `herdr.space`/`herdr.tab` labels, and multi-agent handoffs. Invoke `/skill:herdr-orchestration` to load it on demand.
