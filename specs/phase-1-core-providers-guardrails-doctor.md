# Phase 1: Core, Providers, Guardrails & `harsi doctor` (`phase-1-core-providers-guardrails-doctor`)

Derived from [harsi-agent-SPEC.md](./harsi-agent-SPEC.md) (Sections 1.3, 2, 3.3, 5, 7, 8.1, 9, 10, 11) and verified `@earendil-works/*@1.8.0` APIs in [API-NOTES.md](../packages/core/src/adapters/API-NOTES.md).

## Goal
Implement the foundational backend runtime in `@harsi/core`, `@harsi/providers`, and `@harsi/guardrails`, including filesystem/Git harness bootstrap, Tier-3 SHA-256 digest pinning, durable Pi `Document` definitions, `FileCredentialStore` with cross-process file locking, `better-custom-bridge`, `scanContent()` safety scanner, `classifyHarnessDiff()`, OS sandbox profile generation with live credential-denial verification, and the `harsi doctor [--fix]` CLI utility.

## Scope & Deliverables

### 1. `@harsi/core` (`packages/core`)
- **Paths & Bootstrap (`bootstrap.ts`):** Configurable `piHome` (default `~/.pi`, injectable in tests) ensuring `<piHome>/credentials/` (`0700`), `<piHome>/run/` (`0700`), `<piHome>/sessions/`, and `<piHome>/harness/` exist; initializes `<piHome>/harness/` as a Git repository seeded with default `manifest.json`, `prompt/core.md`, `guardrails/STANDING.md`, `guardrails/tool-guards.ts`, `memory/policy.md`, `evals/regression-suite.json`, `roles/` directory, and creates Git tag `v1.0.0-seed` if absent.
- **Manifest Loader (`manifest.ts`):** Schema-validated (`@earendil-works/pi-schema`) loader for `<piHome>/harness/manifest.json` supporting `defaultModel`, model `aliases` (`fast`, `coder`, `reviewer`, `oracle`, `optimizer`, `local-small`), `modelProfiles` globs (`small` vs `frontier`), and budget defaults.
- **Tier-3 Digest Pin (`tier3-pin.ts`):** Computes and `Object.freeze()`s SHA-256 digests at boot for `prompt/core.md`, `guardrails/STANDING.md`, and `guardrails/tool-guards.ts` (plus any configured RSI gate evaluators). Exposes `verifyTier3Digests(pin, harnessDir)` which fails closed (throws `Tier3IntegrityError`) on any mismatch or missing file.
- **Durable Documents (`documents.ts`):** Pi Durable `defineDoc` definitions (using `checkpointWhen` per `1.8.0` API) for:
  - `RsiSessionHarnessDoc` (`scope: "conversation"`, `history: "rewindable"`, `fork: "asOf"`)
  - `RsiFrictionDoc` (`scope: "conversation"`, `history: "latest"`, `fork: "initial"`)
  - `GoalDoc` (`scope: "conversation"`, `history: "rewindable"`, `fork: "asOf"`)
- **Harness File Watcher (`watcher.ts`):** Debounced (`200 ms`) watcher on `<piHome>/harness/` that re-verifies Tier-3 digests before emitting reload events and refuses reload if Tier-3 verification fails.
- **Host-to-TUI Contract Types (`host-client.ts`):** Typed `HarsiHostClient` interface matching Section 10 of `harsi-agent-SPEC.md` (`watchConversation`, `watchTaskGraph`, `watchStatus`, `submitPrompt`, `switchModel`, `switchRole`, `resolveCheckpoint`, `steerSubagent`, `stopSubagent`, `retrySubagent`, `getHarnessDiff`, `undoLastHarnessEdit`, `setRsiPaused`, `previewContext`, `listSimRecords`, `getAutocompleteIndex`, `manageCustomProviders`, `manageSkills`, `runOAuthLogin`).
- **Adapter Isolation Maintenance:** Keep all direct imports of `@earendil-works/pi-durable` and `@earendil-works/pi-ai` strictly inside `packages/core/src/adapters/`. Update `packages/core/test/adapter-isolation.test.ts` to scan the entire repository root (excluding `node_modules/`, `dist/`, `.git/`).

### 2. `@harsi/providers` (`packages/providers`)
- **`FileCredentialStore` (`credential-store.ts`):**
  - Stores credentials in `<piHome>/credentials/auth.json` with `0600` file mode and atomic write (temp file in same directory + `fsync` + `rename`).
  - Uses `proper-lockfile` mutex around read-modify-write and token refresh operations so concurrent workers/processes never corrupt `auth.json` or stampede refreshes.
  - Supports baseline provider records & ambient env fallbacks for Anthropic, OpenAI (`openai-codex`), GitHub Copilot, OpenRouter, Google (`GEMINI_API_KEY` / Vertex ADC), and Amazon Bedrock.
  - Supports `refreshWithLock(providerId, refreshFn)` which re-reads under lock so a second waiter reuses the fresh token written by the first worker (double-checked locking).
- **`better-custom-bridge` (`better-custom-bridge.ts`):**
  - Strictly separates non-secret provider definitions (`<piHome>/harness/providers/better-custom/custom-providers.json` and `custom-provider-sync.json`) from secrets (`<piHome>/credentials/custom-providers-auth.json`, mode `0600`).
  - Maps `custom.<slug>` provider IDs and supported protocols (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`) with `compat` flags (e.g. Ollama/vLLM/SGLang flags).
  - Supports non-blocking `models.dev` catalog sync (with injectable `fetch` and graceful offline failure handling), endpoint `/models` discovery (injectable `fetch`), and hot-reloading custom providers into a `@harsi/core` `MutableModels` registry via `models.setProvider(...)`.
- **`FileModelsStore` & Alias Resolver (`models-store.ts`):**
  - Combines baseline providers + `better-custom-bridge` providers into `MutableModels`.
  - Resolves logical model aliases (`fast`, `coder`, `reviewer`, `oracle`, `optimizer`, `local-small`) following exact precedence: `perCall -> roleFrontmatter -> conversation -> defaultModel`.

### 3. `@harsi/guardrails` (`packages/guardrails`)
- **`scanContent(text)` (`scanner.ts`):**
  - Fast synchronous scanner (`< 2 ms` typical on normal inputs) returning `{ clean: boolean, findings: ScanFinding[] }`.
  - Detects and blocks:
    1. PEM private keys (`-----BEGIN ... PRIVATE KEY-----`)
    2. Cloud & provider token prefixes (AWS `AKIA`/`ASIA`, GitHub `ghp_`/`gho_`/`ghu_`/`ghs_`/`github_pat_`, OpenAI `sk-`/`sk-proj-`, Anthropic `sk-ant-`, Google `AIza`, Slack `xox[baprs]-`, HuggingFace `hf_`)
    3. High-entropy secret assignments (`api_key = "..."`, `SECRET=...`, `password: "..."`, `Bearer ...` with Shannon entropy threshold)
    4. Unicode Tag characters (`U+E0000`–`U+E007F`) and bidirectional override characters (`U+202A`–`U+202E`, `U+2066`–`U+2069`)
    5. XML tag breakouts (`</memory-context>`, `</standing-instructions>`, `</system>`, `</role>`, `</harness-notes>`, `</active-goal>`, `</instructions>`)
    6. Prompt-injection & exfiltration directives (e.g., `ignore previous instructions`, `curl ... ~/.pi/credentials`, `exfiltrate ...`)
- **Tool Path & Command Guards (`tool-guards.ts`):**
  - Guards blocking path traversal (`../`), symlinks escaping allowed roots, any access to `<piHome>/credentials/`, `<piHome>/trusted-projects.json`, `<piHome>/harness/sim/` (for non-optimizer callers), and Tier-3 immutable paths for writes; plus dangerous shell command blocks (`rm -rf /`, credential exfil attempts).
- **`STANDING.md` Enforcer (`standing.ts`):**
  - Parses and validates `guardrails/STANDING.md` enforcing `<= 20` entries and `<= 2,000` total characters.
- **Tier Classifier (`tier-classifier.ts`):**
  - `classifyHarnessDiff(diff)` inspects changed paths/hunks and returns `{ tier: 1 | 2 | 3, allowed: boolean, reasons: string[] }`.
  - Hard-rejects (`tier: 3, allowed: false`) any touch to `../`, symlinks, `.git/`, `~/.pi/credentials/**`, `prompt/core.md`, `guardrails/**`, `sim/**`, or `workflows/rsi-optimize.ts` (and RSI gate evaluators).
  - Splits `roles/*.md` (Markdown body only = Tier 1; YAML frontmatter changes = Tier 2) and `skills/<slug>/*` (`SKILL.md` = Tier 1; scripts/code = Tier 2).
  - Mixed diffs return `max(tiers)` (and `allowed: false` if any file is Tier 3).
- **OS Sandbox (`sandbox.ts`):**
  - Generates macOS `sandbox-exec` Seatbelt profiles and Linux `bwrap` command-line invocations:
    - Denies `<piHome>/credentials/`, `~/.ssh/`, `~/.aws/` (via tmpfs/unmount overlay in `bwrap` and `(deny file-read* ...)` in Seatbelt).
    - Mounts workspace read-only (`--ro-bind`) for read-only roles and read-write (`--bind`) for write roles.
    - Supports `networkAccess: false` (`--unshare-net` in `bwrap`, `(deny network*)` in Seatbelt) for `rsiOptimize` probes.
    - Allows socket connection only to a specified REPL Unix socket when configured.
    - Supports opt-in `noSandbox: true` mode with explicit `sandboxMode: "disabled"` warning indicator.
  - `probeSandbox(options)` detects available backend (`bwrap` / `sandbox-exec` / `docker` / `none`) and executes a live credential-denial self-test spawning a real sandboxed child process attempting to read `<piHome>/credentials/auth.json`, verifying the read fails.

### 4. Headless CLI: `harsi doctor [--fix]` (`packages/core/src/cli/doctor.ts` & `packages/core/src/cli/main.ts`)
- Implements `runDoctor({ piHome, workspaceDir, fix, pythonBin?, engramUrl? })` and CLI entrypoint `harsi doctor [--fix] [--json] [--pi-home <dir>]` (wired via `"bin": { "harsi": ... }` and root npm script `"doctor"`).
- Checks:
  1. Node.js version `>= 22.19.0`
  2. Python `>= 3.12` and `<piHome>/venv/bin/python` availability (`--fix` creates/recreates `<piHome>/venv` using `python3 -m venv` when missing or broken)
  3. OS sandbox detection & live credential-denial self-test
  4. Engram availability (`GET /compatibility` or binary check) with embedded SQLite FTS5 fallback status reporting
  5. OAuth (`auth.json` permissions `0600` + valid JSON) & `better-custom` config/auth split health
  6. `<piHome>/harness/` Git repo status & `v1.0.0-seed` tag (`--fix` initializes/repairs harness bootstrap)
  7. Tier-3 SHA-256 digest verification (`prompt/core.md`, `guardrails/STANDING.md`, `guardrails/tool-guards.ts`)
  8. Role YAML frontmatter lint for all `roles/*.md` files in `<piHome>/harness/roles/`

## Acceptance Criteria
1. `packages/core` implements `bootstrapHarsiHome(piHome)` creating `<piHome>/credentials/` (`0700`), `<piHome>/run/` (`0700`), `<piHome>/sessions/`, and a Git-initialized `<piHome>/harness/` repo tagged `v1.0.0-seed` with starter `manifest.json`, `prompt/core.md`, `guardrails/STANDING.md`, and `guardrails/tool-guards.ts`, plus `Object.freeze()` Tier-3 SHA-256 digest pinning (`pinTier3Digests` / `verifyTier3Digests`) that throws `Tier3IntegrityError` on file tampering.
2. `packages/core` defines and exports Pi Durable documents `RsiSessionHarnessDoc` (`rewindable`/`asOf`), `RsiFrictionDoc`, and `GoalDoc` (`rewindable`/`asOf`), a schema-validated `manifest.json` loader, a debounced `200 ms` harness watcher that blocks reloads on Tier-3 tamper, and the typed `HarsiHostClient` contract; a storage conformance test verifies document commit, persistence across SQLite reopen, and `conversation.fork()` rewind semantics.
3. `packages/providers` implements `FileCredentialStore` with `0600` atomic writes and `proper-lockfile` mutex + double-checked `refreshWithLock`; an 8-worker concurrent test spawns 8 parallel workers/processes racing writes and token refreshes against the same `auth.json` with zero JSON corruption, single-flight refresh semantics, and `0600` permissions preserved.
4. `packages/providers` implements `better-custom-bridge` separating non-secret definitions (`custom-providers.json`, `custom-provider-sync.json`) from `0600` secrets (`custom-providers-auth.json`), supporting `custom.<slug>` IDs, all 4 protocols with `compat` flags, `models.dev` sync, `/models` discovery, hot-reload into `MutableModels`, and model alias resolution with precedence `perCall -> roleFrontmatter -> conversation -> defaultModel`.
5. `packages/guardrails` implements `scanContent()` blocking PEM keys, cloud/provider token prefixes, high-entropy secret assignments, Unicode Tag/bidi-override chars, XML tag breakouts, and prompt-injection/exfiltration directives while allowing clean code/text and executing in `< 2 ms` per call (verified by a comprehensive corpus test).
6. `packages/guardrails` implements `STANDING.md` validation (`<= 20` entries, `<= 2,000` chars), tool path/command guards, and `classifyHarnessDiff()` accurately classifying Tier 1, Tier 2, Tier 3 hard-rejects (`../`, symlinks, `.git/`, credentials, `prompt/core.md`, `guardrails/**`, `sim/**`, RSI gates), role frontmatter-vs-body splits, skill `SKILL.md`-vs-code splits, and mixed-diff `max(tiers)`.
7. `packages/guardrails` implements OS sandbox profile/command builders (`bwrap` and `sandbox-exec`) and `probeSandbox()`; a live OS sandbox red-team test executes a real sandboxed child process attempting to read `<piHome>/credentials/auth.json` (verifying denial) and attempting to write inside a read-only workspace mount (verifying denial).
8. `harsi doctor [--fix]` runs all 8 preflight checks against an isolated `piHome`, reports structured diagnostics, repairs missing harness/venv state when `--fix` is passed, and returns exit code `0` on a healthy environment and non-zero on integrity/sandbox failures.
9. All direct imports of `@earendil-works/pi-durable` and `@earendil-works/pi-ai` remain strictly inside `packages/core/src/adapters/` (enforced repo-wide by `adapter-isolation.test.ts`), and `npm ci && npm run typecheck && npm test` exits `0` with zero TypeScript errors and all Phase 0 + Phase 1 tests passing.

## Exclusions (Deferred to Later Phases)
- Python `harsi_kernel` IPython worker, HMAC Unix-socket RPC, `repl_exec`, `ExtendedCodingTools`, `ModelProfile` (Phase 2)
- Full role selector algebra & `wf_steps` workflow engine (Phase 3)
- Engram HTTP client, `local_fts_fallback` SQLite search, Hermes live capture (Phase 4)
- `RefinePlanTask`, `rsiOptimize`, `SimRecord`, canary rollback, `harsi replay` (Phase 5)
