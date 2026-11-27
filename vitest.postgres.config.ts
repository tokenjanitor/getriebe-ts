import config from "./vitest.config.ts";

if (!process.env.GETRIEBE_TEST_POSTGRES_URL?.trim()) {
  throw new Error(
    "Set GETRIEBE_TEST_POSTGRES_URL to a disposable PostgreSQL database before running test:postgres.",
  );
}

export default config;
