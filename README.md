# HARSI

HARSI is a local coding and research agent with a durable conversation history. Instead of presenting the model with dozens of tool schemas, the live agent gives it `repl_exec`: a stateful Python session with role-scoped namespaces for workspace tools, memory, and workflows. The model provider and the Python worker are separate: you can inspect a provider or test its chat template without booting a worker or opening a session database.

## Choose a model before starting a session

From the repository root, with Node.js **22.19 or newer**:

```sh
npm ci
npm run build
harsi() { node ./packages/cli/dist/main.js "$@"; }
harsi models list --provider anthropic
harsi models inspect coder --role scout
```

`list` searches the local chat-model catalog; `inspect` resolves a model ID or manifest alias. Both work offline without credentials. `inspect` shows the catalog's context and output limits, supported thinking levels, startup primer and REPL execution profiles, role permissions, and estimated base prompt size by section. This is a planning estimate, **not** a provider tokenizer count: it excludes history, tool schemas, and turn-specific instructions. Catalog entries (including dynamically registered custom IDs) are not proof that a server serves the model. Use `--json` for scripts.

**Hosted models.** Configure credentials for your chosen provider (for example `ANTHROPIC_API_KEY` for an Anthropic API key). Before starting a session you can test the transport:

```sh
harsi models check coder   # live requests; may incur charges
```

**Open-weight models.** Start a loopback OpenAI-compatible **chat completions** server with a tool-capable model and a matching tool-call template. Supply its actual served ID and deployed limits; the command below is an example, not a downloader or server launcher:

```sh
harsi models add-local local org/my-coder \
  --base-url http://127.0.0.1:8000/v1 --context-window 8192 --max-output 1024
export HARSI_LOCAL_API_KEY=local-placeholder  # only for a server that ignores authentication
harsi models inspect custom.local/org/my-coder --profile small --role scout
harsi models check custom.local/org/my-coder --json
```

`add-local` creates a provider only if its slug is unused. It does not contact the endpoint or persist a key. For an authenticated server, set the actual credential in your environment; `--key-env NAME` selects a different variable. For remote endpoints, other protocols, or multiple static models per provider, use the existing custom-provider drawer/configuration instead. Keep secrets outside `harness/providers/`.

`check` sends a fixed synthetic prompt and a single inert tool declaration. If the model emits the expected native call with valid arguments, HARSI supplies a fresh marker and checks the model's final reply for that marker. No generated code is executed, no workspace content is sent, and no session is opened. The two requests share a 60-second abort signal. A failure at `request` points to credentials, connectivity, tool formatting, or instruction following; at `result`, check the server's handling of tool-result messages and the model's final answer. A failure is specific to this probe, not a verdict on the model.

## Run and compare

For live sessions install Python **3.12+**, Git, and the OS sandbox (bubblewrap on Linux). `doctor --fix` initializes local state and the worker environment; run `doctor` to inspect the checks. Keep sandboxing enabled. Use `--pi-home <dir>` consistently across commands to isolate experiments from your normal home.

```sh
harsi doctor --fix
harsi --model coder --role scout --prompt 'Summarize the package layout' --print
harsi --model custom.local/org/my-coder --profile small      # interactive
harsi --resume
```

A profile changes the primer and REPL ergonomics, **not permissions**. `small` adds examples, has a lower stdout cap, and enables a soft cell budget and earlier compaction. `frontier` uses the shorter primer. Omit `--profile` to keep automatic selection: the startup primer uses the model ID, while REPL execution can also use metadata such as context window. An unfamiliar short-context model can therefore have different automatic profiles. A forced profile applies to this invocation's REPL, including model switches; pass it again when resuming. Open weights do not imply small capabilities: try both profiles on a representative task.

```sh
# Exercise the benchmark plumbing without a live model:
npm run eval:rsi -- --faux --profile small --ablate --json
# For a real comparison, run these separately with a configured model (billable):
# npm run eval:rsi -- --model coder --profile frontier --json
# npm run eval:rsi -- --model coder --profile small --json
```

The evaluation report records the requested profile. Compare gate pass rate and REPL errors first, then turns, tokens/task and cost. All arms of one run use the same override; the optional minimal ablation arm keeps its deliberately stripped primer. Faux results test reproducibility, not model quality.

## Where the pieces live

| Component | Responsibility |
| --- | --- |
| `packages/core` | Manifest, bootstrap, durable data types, and upstream SDK adapters |
| `packages/providers` | Built-in/custom model registry, credentials, model resolution, and transport check |
| `packages/repl` + `python/harsi_kernel` | Prompt assembly, worker supervision, Python namespaces and host RPC |
| `packages/guardrails` | Sandbox policy, guarded tool operations, content scanning, and harness change classification |
| `packages/roles` | Role and skill discovery, project trust, and capability ceilings |
| `packages/workflows` | Subagent execution, budgets, worktrees, and workflow journal |
| `packages/memory` | Engram integration, SQLite FTS5 fallback, standing notes, and skill synthesis |
| `packages/rsi` | Candidate evaluation and promotion, canary monitoring, host client, and evaluation reports |
| `packages/cli` | Live host composition, terminal UI, headless commands, diagnostics, and replay |

See [the agent specification](specs/harsi-agent-SPEC.md) for the design and [the evaluation fixtures](examples/rsi-harness/README.md) for the archived tasks. Run `npm run typecheck` and `npm test` for regular verification. Oracle-owned behavior has a separate [gap-check workflow](AGENTS.md).

## Measuring recursive improvement

See the [RSI evidence study](specs/rsi-evidence-study.md) for the promotion audit, reproducible negative controls, and the opt-in measured workflow. It compares the same cases on the same deployment before and after a proposed edit, rather than crediting unobserved changes in model behavior. Use `npm run --silent eval:rsi:compare -- reference.json candidate.json` to inspect saved trial batches without inference or promotion.
