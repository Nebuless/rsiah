# TUI-4 Decisions: Focused Dashboards & Live Interactive CLI Runtime

1. **Adapter Isolation Maintained in `live-runtime.ts`:**
   - `packages/cli/src/live-runtime.ts` must NOT import directly from `@earendil-works/pi-durable` or `@earendil-works/pi-ai`. Instead, import everything it needs (`Harness`, `openNodeSqliteStorage`, `NodeExecutionEnv`, `Models`, `Registry`, `BACKGROUND_CONTEXT`, etc.) from `@harsi/core` (adding any missing thin re-exports inside `packages/core/src/adapters/` if needed).

2. **Real `custom.<slug>/<modelId>` Provider Resolution:**
   - Ensure `FileModelsStore` / `better-custom-bridge` registers configured custom providers (from `~/.pi/harness/providers/better-custom/custom-providers.json` + `~/.pi/credentials/custom-providers-auth.json`) onto the `Models` instance passed to `Harness.open(...)`, so any OpenAI-compatible endpoint (including `custom.crtxi-1/gpt-6.2-sol` and `custom.crtxi-1/hf:thinkingmachines/Inkling-2-Mini` and our local mock HTTP test server) streams tool calls and completions seamlessly through `@earendil-works/pi-ai`.
   - When a model ID on a custom provider is requested via `--model custom.<slug>/<modelId>`, if that exact `modelId` isn't already pre-listed in `custom-providers.json`'s static `models` array, dynamically register a sensible OpenAI-completions model descriptor on that custom provider so valid remote model slugs work without manual re-sync!

3. **Rich `watchConversation` Telemetry for TUI REPL Cards:**
   - Enhance `createHarsiHostClient`'s `watchConversation` in `packages/rsi/src/host-client-impl.ts` (if needed) to surface `repl_exec` tool calls, their code/stdout/exit status/diffs, and any turn error messages cleanly so `TranscriptView` + `ReplCard` show real agent work live in the terminal.
