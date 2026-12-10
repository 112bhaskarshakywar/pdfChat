import { config } from "../config.js";
import { logger } from "../logger.js";

export const EMBEDDING_DIMS = 384; // must match vector(384) in the migration

export interface Embedder {
  /** Embed passages (document chunks). */
  embedPassages(texts: string[]): Promise<number[][]>;
  /** Embed a search query. */
  embedQuery(text: string): Promise<number[]>;
}

const MODEL = process.env.EMBEDDING_MODEL ?? "Xenova/multilingual-e5-small";

// ---------------------------------------------------------------- local transformer model
type Extractor = (texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

class LocalEmbedder implements Embedder {
  private extractor: Promise<Extractor> | undefined;
  private readonly e5 = /e5/i.test(MODEL); // e5 models need "query: " / "passage: " prefixes

  private load(): Promise<Extractor> {
    this.extractor ??= (async () => {
      const { pipeline, env } = await import("@huggingface/transformers");
      env.cacheDir = config.MODELS_DIR;
      logger.info({ model: MODEL }, "loading embedding model (first run downloads it)");
      const ex = (await pipeline("feature-extraction", MODEL, { dtype: "q8" })) as unknown as Extractor;
      const probe = (await ex(["probe"], { pooling: "mean", normalize: true })).tolist();
      if (probe[0]?.length !== EMBEDDING_DIMS) {
        throw new Error(`Embedding model ${MODEL} outputs ${probe[0]?.length} dims, expected ${EMBEDDING_DIMS}`);
      }
      return ex;
    })();
    // If loading fails (e.g. offline) allow a retry on the next call instead of caching the rejection.
    this.extractor.catch(() => (this.extractor = undefined));
    return this.extractor;
  }

  warmup() {
    return this.load().then(() => undefined);
  }

  private async run(texts: string[]): Promise<number[][]> {
    const ex = await this.load();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16);
      out.push(...(await ex(batch, { pooling: "mean", normalize: true })).tolist());
    }
    return out;
  }

  embedPassages(texts: string[]) {
    return this.run(this.e5 ? texts.map((t) => `passage: ${t}`) : texts);
  }

  async embedQuery(text: string) {
    return (await this.run([this.e5 ? `query: ${text}` : text]))[0]!;
  }
}

// ---------------------------------------------------------------- offline deterministic fallback
/** Feature-hashing bag of words. Weak semantically, but offline and deterministic: for dev/tests only. */
export function hashEmbed(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMS).fill(0);
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
    v[Math.abs(h) % EMBEDDING_DIMS]! += (h & 0x100) ? 1 : -1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

class HashEmbedder implements Embedder {
  async embedPassages(texts: string[]) {
    return texts.map(hashEmbed);
  }
  async embedQuery(text: string) {
    return hashEmbed(text);
  }
}

let instance: Embedder | undefined;
export function getEmbedder(): Embedder {
  instance ??= config.EMBEDDINGS === "hash" ? new HashEmbedder() : new LocalEmbedder();
  return instance;
}

export function warmupEmbedder(): void {
  const e = getEmbedder();
  if (e instanceof LocalEmbedder) e.warmup().catch((err) => logger.warn({ err: String(err) }, "embedding warmup failed; will retry on first use"));
}
