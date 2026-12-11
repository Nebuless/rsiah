# packages/providers — models & credentials

## Purpose

Resolves model references to live providers, stores credentials and model registries outside the sandbox, and implements the custom (OpenAI-compatible) transport.

## Ownership

`models-store.ts`, `credential-store.ts`, `atomic-fs.ts`, `better-custom-bridge.ts`, `tool-call-check.ts`.

## Local Contracts

- Secrets live in the credentials dir under `piHome`, never in `harness/providers/` and never in a committed file. Env fallbacks come from `BUILTIN_PROVIDER_ENV_VARS` (e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `COPILOT_GITHUB_TOKEN`).
- `add-local` registers a provider only when the slug is unused, never contacts the endpoint, and never persists the key; `--key-env NAME` selects the env var.
- All registry/credential writes go through `writeFileAtomic` + `withFileLock`; concurrent refresh uses `RefreshWithLockOptions { expiryLeewayMs, now }`.
- Built-in provider readiness: `inspectBuiltinProviderCredentials` reports presence/source only, `syncBuiltinProviderModels` writes discovered models to the registry, `selectAvailableDefaultModel` picks a default from available credentials. `BuiltinProviderId` is derived from `BUILTIN_PROVIDER_ENV_VARS` — add the env var mapping and the surface together.
- `tool-call-check` sends a fixed synthetic prompt with one inert tool declaration and a 60s abort. It must never include generated code, workspace content, or session data.

## Work Guidance

- New built-in provider: add the provider, its env var mapping, and the `models list/inspect` surface together.
- Never log, echo, or persist a credential value; report only presence and source.

## Verification

- `npx vitest run packages/providers` (`better-custom-bridge`, `credential-store-concurrency`).
- `harsi models list|inspect` offline; `harsi models check <ref>` for a live request (charges may apply).

## Child DOX Index

No child docs.
