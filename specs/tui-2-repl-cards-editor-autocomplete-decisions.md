# TUI-2 Decisions: Collapsed REPL Cards, Editor Autocomplete & Command Parser

1. **Fast Fuzzy Scoring (`< 15 ms` on 5,000 Files):**
   - Pre-normalize lowercase target strings once when the `AutocompleteIndex` is loaded/updated (`WorkspaceIndex`), use a tight zero-allocation subsequence + basename-boundary scorer with early exit and top-K partial selection (`limit = 10`), keeping queries well under `15 ms` even on 5,000+ file paths.

2. **Clean View-Open Hook Contract for TUI-3 / TUI-4:**
   - `CommandDispatcher` invokes typed UI callbacks (`openOverlay("model" | "role" | "palette" | "checkpoint")`, `openDrawer("custom-provider" | "skills")`, `openDashboard("workflow" | "agents" | "preview-context" | "sim")`) so TUI-3 overlays/drawers and TUI-4 dashboards plug in without rewriting command parsing.

3. **Zero Backend Coupling:**
   - Reuse existing `HostConversationUpdate` + structured metadata helpers (no direct imports of `pi-durable` or `pi-ai`).
