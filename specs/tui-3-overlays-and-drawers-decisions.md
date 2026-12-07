# TUI-3 Decisions: Core Overlays, Modals & Management Drawers

1. **Host-Client Contract Continuity:**
   - All overlay/drawer actions flow strictly through `HarsiHostClient` (`switchModel`, `switchRole`, `resolveCheckpoint`, `manageCustomProviders`, `manageSkills`, `watchTaskGraph`, `getAutocompleteIndex`) with zero direct filesystem writes to `~/.pi/credentials/` from TUI components.

2. **Masked Secret Entry:**
   - `CustomProviderDrawer` buffers the raw API key in memory during form entry and renders `•`.repeat(key.length) on screen; pressing `Esc` or submitting clears the local form secret buffer immediately.

3. **Modal Priority & Scope Switching:**
   - Opening any overlay/drawer pushes `KeymapScope = "overlay"` so Main Chat keys (`e`/`d`/`o`) and `EditorBar` do not intercept navigation keys; dismissing restores `"main"` cleanly.
