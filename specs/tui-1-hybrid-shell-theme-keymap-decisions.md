# TUI-1 Decisions: Hybrid Shell, Theme, Keymap, Slots & Status Footer

1. **Real `@earendil-works/pi-tui@1.8.0` Integration:**
   - Exact-pin `"@earendil-works/pi-tui": "1.8.0"` in `packages/cli/package.json`.
   - Inspect `node_modules/@earendil-works/pi-tui` `.d.ts` files first and record exact class/function names (`TUI`, `ProcessTerminal`, `matchesKey`, `Container`, `Text`, `Editor`, `SelectList`, etc.) in `packages/cli/src/PI-TUI-API-NOTES.md` so TUI-1 through TUI-4 use the authentic library primitives rather than hand-rolled approximations.

2. **Testability Under Virtual/Mock Terminal:**
   - Support an injectable `Terminal` interface (compatible with `pi-tui`'s `Terminal` interface) so PTY/frame tests can capture exact ANSI output bytes (including `\x1b[?2026h` / `\x1b[?2026l` and `\x1b[?1049h` / `\x1b[?1049l`), send keystrokes, resize columns/rows, and verify differential rendering deterministically without flaky TTY dependencies.

3. **Zero Core/Backend Coupling:**
   - `packages/cli`'s TUI modules talk to the backend exclusively through `@harsi/core`'s `HarsiHostClient` interface (never importing `@earendil-works/pi-durable` or `@earendil-works/pi-ai` directly).
