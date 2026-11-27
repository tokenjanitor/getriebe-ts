import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude:
      process.env.GETRIEBE_TEST_ARCHIVED_SERVERS === "true"
        ? configDefaults.exclude
        : [...configDefaults.exclude, "apps/server-{fastify,nest}/**"],
    testTimeout: 30_000,
  },
});
