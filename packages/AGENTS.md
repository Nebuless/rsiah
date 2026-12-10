# Package guide

The nine directories here are npm workspaces. Their public entry points are
`src/index.ts`; Vitest resolves workspace imports directly to those sources.

## Where to look

- `cli/src/main.ts` starts the CLI. `cli/src/app.ts` and
  `cli/src/tui-adapter.ts` connect the terminal interface.
- `core` integrates the model and durable harness. `guardrails` provides
  policy checks used by execution paths.
- `providers`, `roles`, `workflows`, and `memory` provide the
  corresponding runtime services.
- `repl` bridges the TypeScript runtime and Python kernel.
- `rsi` contains measured workflows, the fast loop, host client and evaluation
  runner. Keep their separate execution paths in mind when changing behavior.

## Verification

Ordinary tests live under each package's `test/` directory and end in
`.test.ts`. Oracle tests end in `.oracle.ts` and follow the root oracle
instructions. The root `npm run typecheck` checks every package's test types.
The package script named `test:oracles` invokes Vitest directly, so use the
root-documented gap check for oracle work instead.
