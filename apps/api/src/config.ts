import { z } from "zod";

const bool = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  API_PORT: z.coerce.number().default(4000),
  WEB_ORIGIN: z.string().url().default("http://localhost:3000"),
  COOKIE_SECURE: bool,

  DATABASE_URL: z.string().min(1),
  MIGRATION_DATABASE_URL: z.string().optional(),
  APP_DB_PASSWORD: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5-5"),

  EMBEDDINGS: z.enum(["local", "hash"]).default("local"),
  MODELS_DIR: z.string().default(".models"),

  // Limits (all deliberately conservative; see README "Limits")
  MAX_UPLOAD_MB: z.coerce.number().default(25),
  MAX_DOCS_PER_USER: z.coerce.number().default(100),
  MAX_PAGES_PER_DOC: z.coerce.number().default(600),
  MAX_CHUNKS_PER_DOC: z.coerce.number().default(4000),
  SESSION_DAYS: z.coerce.number().default(14),

  // Retrieval tuning
  RETRIEVE_TOP_K: z.coerce.number().default(10),
  // Below this cosine similarity AND no keyword hit => refuse without calling the LLM.
  MIN_SIMILARITY: z.coerce.number().default(0.22),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  return parsed.data;
}

export const config: Config = loadConfig();
