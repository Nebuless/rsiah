# `@earendil-works/*@1.8.0` Verified API Notes & Spec Deltas

Verified against installed `.d.ts` declarations in `node_modules/@earendil-works/*` (`1.8.0`).
All direct imports from `@earendil-works/pi-durable` and `@earendil-works/pi-ai` are isolated inside `packages/core/src/adapters/` and re-exported through `@harsi/core`.

---

## 1. Verified Package Inventory (`1.8.0`)

| Package | Adapter File | Verified Entrypoints Used |
| :--- | :--- | :--- |
| `@earendil-works/pi-durable` | `durable.ts` | `.`, `./storage/sqlite`, `./storage/sqlite/node`, `./env`, `./env/node`, `./tools`, `./tool-search` |
| `@earendil-works/pi-ai` | `ai.ts` | `.`, `./utils/identity` |
| `@earendil-works/chord` | `chord.ts` | `./context`, `./delta`, `./json`, `./watch`, `./sqlite`, `./sqlite/node` |
| `@earendil-works/pi-schema` | `schema.ts` | `.`, `./formats` |
| `@earendil-works/pi-telemetry` | `telemetry.ts` | `.` |

---

## 2. Deltas Between `harsi-agent-SPEC.md` Prose and `@earendil-works/*@1.8.0`

### 2.1 `Harness.open` & `HarnessOptions` (`@earendil-works/pi-durable`)
- **Spec prose (§2, Step 6):** Mentions opening `Harness` with `resolveConversationEnv`.
- **Actual `1.8.0` signature:**
  ```ts
  Harness.open<Tool extends ToolRegistration>(
    storage: Storage,
    options: HarnessOptions<Tool>,
    context: Context,
  ): Promise<Harness>
  ```
  - The environment builder field on `HarnessOptions` is `env?: (target: EnvTarget, context: Context) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>` (where `EnvTarget` is `{ conversationId, cwd?, read }`), **not** `resolveConversationEnv`.
  - Every `Harness`, `Session`, `Conversation`, and `Storage` async method takes an explicit Chord `Context` parameter (e.g. `BACKGROUND_CONTEXT`).
  - `Harness.open` starts with `inspect(ctx).scheduling === "paused"`. Call `harness.resume()` to enable background/recovered task scheduling (submission methods like `conversation.submit()` also enable scheduling).
  - `harness.close(context)` seals admission, flushes deferred commits, and closes the underlying `Storage`.

### 2.2 SQLite Storage Subpath Exports (`@earendil-works/pi-durable/storage/sqlite/node`)
- `openNodeSqliteStorage(path: string, options?: NodeSqliteStorageOptions): Promise<SqliteStorage>` is **not** exported from `@earendil-works/pi-durable` root; it lives under `@earendil-works/pi-durable/storage/sqlite/node`.
- `SqliteStorage`, `applySqliteMigrations`, `CURRENT_SQLITE_SCHEMA_VERSION`, and `SQLITE_MIGRATIONS` live under `@earendil-works/pi-durable/storage/sqlite`.
- `NodeSqliteDatabase` and `openNodeSqliteDatabase` originate in `@earendil-works/chord/sqlite/node` (backed by Node's built-in `node:sqlite` `DatabaseSync`, requiring Node `>= 22.19.0`).
- Wrapper provided in `durable.ts`: `openSqliteHarness(dbPath, options, context?, sqliteOptions?)` returns `{ storage, harness }`.

### 2.3 `ExecutionEnv` & `NodeExecutionEnv` (`@earendil-works/pi-durable/env*`)
- `ExecutionEnv` extends `FileSystem & Shell` in `@earendil-works/pi-durable/env`, and `NodeExecutionEnv` lives in `@earendil-works/pi-durable/env/node`.
- **Important for Phase 1–2 (`glob` / `find`):** `FileSystem.listFiles?` is optional on `FileSystem` and is **not implemented** on `NodeExecutionEnv` in `1.8.0`. Fallbacks (such as `rg --files` or `openDirReader`) are required when `env.listFiles` is `undefined`.
- Built-in coding tools (`createCodingTools`, `CodingTools`, `createReadTool`, `createWriteTool`, `createEditTool`, `createBashTool`) are exported from `@earendil-works/pi-durable/tools`.
- BM25 search (`createToolSearchExtension`, `createToolSearchTool`) is exported from `@earendil-works/pi-durable/tool-search`.

### 2.4 `AgentChange` vs `AgentState`, `defineTool`, `defineDoc`, `defineTask`, `defineSignal`
- **`AgentChange` vs `AgentState`:** `harness.root(ctx, { agent })` and `conversation.configure(change, ctx)` take `AgentChange` where `extensions`, `tools`, and `modelTools` accept object/array references (`readonly Extension[]`, `readonly ToolRegistration[]`), while persisted `AgentState` stores string names (`string[]`).
- **`defineTool`:**
  - `ToolRegistration.execute(args, api, context)` returns `Promise<ToolExecutionResult<TDetails> | ToolPark<C>>`.
  - `ToolExecutionResult.output` is typed as `ToolResultMessage["content"]` (`(TextContent | ImageContent)[]`), **not** a bare `string`. Streaming text output during execution uses `api.output(chunk: string | Uint8Array)` (which becomes text content when `output` is omitted).
  - `callers` accepts `readonly ("model" | "tools")[]`; `replay` accepts `"safe" | "unsafe"`.
- **`defineDoc` / `defineDocFamily`:**
  - `CommonDocDefinition<T>` requires `checkpointWhen(value: Readonly<T>, ops: readonly Op[], info: CheckpointInfo): boolean` in addition to `kind`, `version`, and `initial()`.
  - Conversation docs must specify `scope: "conversation"` plus `{ history: "latest", fork: "current" | "initial" }` or `{ history: "rewindable", fork: "asOf" | "current" | "initial" }`.
- **`defineTask`:**
  - `TaskDefinition<I, S extends { phase: string }, R, H>` requires `name`, `version`, `initial(input)`, exhaustive `phases` map, and `abort(task, runtime, context)`.
  - `tx.createTask(task, input, options, ...)` requires `options.ownership` (`{ kind: "conversation" } | { kind: "task", taskId }`).
- **`defineSignal`:**
  - Accepts `{ name, version, schema, migrate? }` where `schema` is a `@earendil-works/pi-schema` object schema; `SignalToken.key(k)` constructs a `SignalKey<T>`.
- **`Conversation.fork`:**
  - `conversation.fork(at: EntryId, options: ConversationCreateOptions, context: Context)` requires `options.ownership` (`{ kind: "ownerless" } | { kind: "task", taskId }`).
- **Host-defined domain concepts (not in `pi-durable@1.8.0`):** `WorkflowTask`, `wf_steps`, `RsiSessionHarnessDoc`, `RsiFrictionDoc`, and `GoalDoc` are `harsi` application definitions built on top of `defineTask` / `defineDoc` in later phases.

### 2.5 `Models`, `fauxProvider`, and `Context` Name Collision (`@earendil-works/pi-ai` vs `@earendil-works/chord/context`)
- **`Context` collision:** `@earendil-works/chord/context` exports `Context` (cancellation + telemetry propagation context), whereas `@earendil-works/pi-ai` exports `Context` (LLM request payload `{ systemPrompt?, messages, tools? }`). In `packages/core/src/adapters/ai.ts`, `pi-ai`'s `Context` is re-exported as `AiContext` so `@harsi/core` exports `Context` unambiguously as Chord's runtime `Context`.
- **`Models` construction:** `createModels(options?: CreateModelsOptions)` returns `MutableModels` (`setProvider`, `deleteProvider`, `clearProviders`). Built-in providers are not auto-registered; concrete providers are imported from `@earendil-works/pi-ai/providers/<id>` or constructed via `createProvider(...)` / `fauxProvider(...)`.
- **`fauxProvider` shape (spec §11):** `fauxProvider(options?)` returns a `FauxProviderHandle` (`{ provider, api, models, getModel, state, setResponses, appendResponses, getPendingResponseCount }`), **not** a bare `Provider` or `Models`. Register it on a `MutableModels` instance with `models.setProvider(faux.provider)` (wrapped as `createFauxModels(options?)` in `ai.ts`).
- **Faux response builders:** `fauxAssistantMessage(content, options?)`, `fauxText(text)`, `fauxThinking(thinking)`, and `fauxToolCall(name, args, options?)` are all exported directly from `@earendil-works/pi-ai` `1.8.0`.
- **`better-custom-bridge`:** Not part of `@earendil-works/pi-ai@1.8.0`; implemented in `@harsi/providers` (Phase 1).

### 2.6 `pi-schema` and `pi-telemetry` (`1.8.0`)
- `@earendil-works/pi-schema`: Zero-eval JSON Schema builders (`obj`, `str`, `num`, `int`, `bool`, `arr`, `opt`, `lit`, `union`, `oneOf`, `nullable`, `nul`, `map`, `tuple`, `bigint`, `bytes`, `recursive`, `unknown`, `unsafe`), `compile`, `Validator`, `CoercingValidator`, `equal`, `Static<S>`, and `./formats`.
- `@earendil-works/pi-telemetry`: `defineTelemetrySchema`, `createTypedMetrics`, `createTypedSpanStarter`, `NOOP_TELEMETRY_CONTEXT`, `InMemoryTelemetryContext`, `telemetryNow`, and trace/metric contracts.
