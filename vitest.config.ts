import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Undo per-test state automatically so tests cannot leak into each other.
    // (`clearMocks` is already on by default in Vitest 5.)
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,

    projects: [
      {
        test: {
          name: "unit",
          include: ["test/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          environment: "node",
          // Starts one disposable PostgreSQL container per run (Docker required).
          globalSetup: ["test/integration/setup/postgres-container.ts"],
          // Real database round-trips are slower than unit tests.
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
