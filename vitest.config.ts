import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      "packages/petri/verification/veil/.lake/**",
    ],
    testTimeout: 30_000,
  },
});
