# Phase 0 Decisions (`phase-0-dependency-spike`)

1. **Package Manager:** `npm` workspaces with committed `package-lock.json` (matches `npm ci && npm run typecheck` in Section 11 of `harsi-agent-SPEC.md`).
2. **Module System & TypeScript:** Native ESM (`"type": "module"`), `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, targeting Node `>= 22.19.0`.
3. **Test Runner:** `vitest` pinned in root `devDependencies`, invoked via root `npm test` (`vitest run`).
4. **Core Dependency Pinning:** All five `@earendil-works/*` packages (`pi-durable`, `pi-ai`, `chord`, `pi-schema`, `pi-telemetry`) pinned to exact `"1.8.0"` in `packages/core/package.json` (and re-exported through `packages/core/src/adapters/`).
5. **Adapter Isolation Rule:** No file outside `packages/core/src/adapters/` may import from `@earendil-works/pi-durable` or `@earendil-works/pi-ai` (including tests, which must go through `packages/core/src/adapters/` or `@harsi/core`).
6. **Real `.d.ts` Fidelity:** Inspect actual installed `.d.ts` files in `node_modules/@earendil-works/` before writing adapters. Never fabricate APIs or paper over mismatches with `any`; document any naming/API differences from `harsi-agent-SPEC.md` in `packages/core/src/adapters/API-NOTES.md` so Phases 1–5 build cleanly on real APIs.
7. **Branch & Commit Hygiene:** Work stays on `specloop/harsi-agent-v1-core`. Commit `feat(phase-0-dependency-spike): initial implementation` after all tests and `npm ci && npm run typecheck` pass.
