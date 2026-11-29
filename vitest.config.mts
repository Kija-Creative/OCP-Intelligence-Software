import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": r("./src"),
      // `server-only` throws outside the React server graph; stub it for unit tests.
      "server-only": r("./tests/helpers/server-only-stub.ts"),
    },
  },
  test: {
    environment: "node",
    env: { LOG_LEVEL: "error" }, // keep test output readable; failures still surface
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts", "src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: "forks",
    // PGlite instances are heavyweight; cap parallel workers.
    maxWorkers: 3,
  },
});
