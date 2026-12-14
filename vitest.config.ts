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
    ],
  },
});
