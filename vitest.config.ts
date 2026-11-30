import { configDefaults, defineConfig } from "vitest/config";

const exclude = [
  ...configDefaults.exclude,
  "packages/petri/verification/veil/.lake/**",
];

export default defineConfig({
  test: {
    exclude:
      process.env.GETRIEBE_TEST_ARCHIVED_SERVERS === "true"
        ? exclude
        : [...exclude, "apps/server-{fastify,nest}/**"],
    testTimeout: 30_000,
  },
});
