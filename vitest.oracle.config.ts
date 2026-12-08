import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@harsi/core": resolve(import.meta.dirname, "packages/core/src/index.ts"),
      "@harsi/providers": resolve(import.meta.dirname, "packages/providers/src/index.ts"),
      "@harsi/guardrails": resolve(import.meta.dirname, "packages/guardrails/src/index.ts"),
      "@harsi/repl": resolve(import.meta.dirname, "packages/repl/src/index.ts"),
      "@harsi/roles": resolve(import.meta.dirname, "packages/roles/src/index.ts"),
      "@harsi/workflows": resolve(import.meta.dirname, "packages/workflows/src/index.ts"),
      "@harsi/memory": resolve(import.meta.dirname, "packages/memory/src/index.ts"),
      "@harsi/rsi": resolve(import.meta.dirname, "packages/rsi/src/index.ts"),
      "@harsi/cli": resolve(import.meta.dirname, "packages/cli/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.oracle.ts"],
  },
});
