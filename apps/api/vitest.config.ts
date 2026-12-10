import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: process.env.DATABASE_URL ?? "postgres://unused:unused@localhost:5432/unused",
      EMBEDDINGS: "hash",
      ANTHROPIC_API_KEY: "test-key",
      LOG_LEVEL: "silent",
    },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
