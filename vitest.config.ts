import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    execArgv: ["--disable-warning=ExperimentalWarning"],
    testTimeout: 15_000,
    hookTimeout: 60_000,
  },
});
