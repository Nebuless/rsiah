import { defineConfig } from "vitest/config";
import baseConfig from "../../vitest.oracle.config.js";

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    include: ["test/**/*.oracle.ts"],
  },
});
