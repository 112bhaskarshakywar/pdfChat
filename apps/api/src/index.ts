import { createApp } from "./app.js";
import { config } from "./config.js";
import { pool } from "./db/pool.js";
import { warmupEmbedder } from "./ingest/embeddings.js";
import { logger } from "./logger.js";

if (!config.ANTHROPIC_API_KEY) {
  logger.warn("ANTHROPIC_API_KEY is not set: uploads work, but answering questions will return 503");
}

const app = createApp();
const server = app.listen(config.API_PORT, () => {
  logger.info({ port: config.API_PORT }, "api listening");
  warmupEmbedder(); // load the embedding model in the background so the first upload isn't slow
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    logger.info({ sig }, "shutting down");
    server.close(() => void pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
