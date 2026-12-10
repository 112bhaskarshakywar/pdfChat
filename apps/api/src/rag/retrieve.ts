import type { Db } from "../db/pool.js";
import { toVector } from "../db/pool.js";
import type { RetrievedChunk } from "./types.js";

const STOPWORDS = new Set(
  "a an and are as at be by for from has have how i in is it its of on or that the this to was were what when where which who why will with do does did can could should would about into than then there their they them you your my our we".split(" "),
);

/** Safe tsquery: only letters/digits survive, so user text can never inject tsquery operators. */
export function buildTsQuery(text: string): string | null {
  const tokens = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2 && !STOPWORDS.has(t)))].slice(0, 24);
  return tokens.length ? tokens.join(" | ") : null;
}

interface Row {
  id: string;
  document_id: string;
  name: string;
  version: number;
  ord: number;
  kind: "text" | "table";
  section: string | null;
  page_start: number | null;
  page_end: number | null;
  content: string;
  sim?: number;
}

const SELECT = `c.id, c.document_id, d.name, d.version, c.ord, c.kind, c.section, c.page_start, c.page_end, c.content`;
const POOL = 30; // candidates per retriever
const RRF_K = 60;

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  bestSimilarity: number;
  keywordHits: number;
}

/**
 * Hybrid retrieval: dense vectors catch paraphrases, full-text catches exact terms/IDs/clause numbers
 * that embeddings blur. Merged with Reciprocal Rank Fusion (no score calibration needed).
 * Only chunks of documents with status='ready' are searchable: the old version of a replaced
 * document is deleted in the same transaction that publishes the new one.
 */
export async function retrieve(
  db: Db,
  args: { queryVector: number[]; queryText: string; documentIds?: string[]; topK: number },
): Promise<RetrievalResult> {
  const scope = args.documentIds?.length ? args.documentIds : null;

  const vec = await db.query<Row>(
    `SELECT ${SELECT}, 1 - (c.embedding <=> $1::vector) AS sim
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE d.status = 'ready' AND ($2::uuid[] IS NULL OR c.document_id = ANY($2::uuid[]))
     ORDER BY c.embedding <=> $1::vector LIMIT ${POOL}`,
    [toVector(args.queryVector), scope],
  );

  const tsq = buildTsQuery(args.queryText);
  const fts = tsq
    ? await db.query<Row>(
        `SELECT ${SELECT}
         FROM chunks c JOIN documents d ON d.id = c.document_id, to_tsquery('simple', $1) q
         WHERE d.status = 'ready' AND c.tsv @@ q AND ($2::uuid[] IS NULL OR c.document_id = ANY($2::uuid[]))
         ORDER BY ts_rank_cd(c.tsv, q, 1) DESC LIMIT ${POOL}`,
        [tsq, scope],
      )
    : { rows: [] as Row[] };

  const merged = new Map<string, RetrievedChunk>();
  const add = (rows: Row[], isVector: boolean) =>
    rows.forEach((r, rank) => {
      const existing = merged.get(r.id);
      const inc = 1 / (RRF_K + rank + 1);
      if (existing) {
        existing.score += inc;
        if (isVector) existing.similarity = r.sim ?? null;
      } else {
        merged.set(r.id, {
          id: r.id,
          documentId: r.document_id,
          docName: r.name,
          docVersion: r.version,
          ord: r.ord,
          kind: r.kind,
          section: r.section,
          pageStart: r.page_start,
          pageEnd: r.page_end,
          content: r.content,
          similarity: isVector ? (r.sim ?? null) : null,
          score: inc,
        });
      }
    });
  add(vec.rows, true);
  add(fts.rows, false);

  const chunks = [...merged.values()].sort((a, b) => b.score - a.score).slice(0, args.topK);
  return {
    chunks,
    bestSimilarity: Math.max(0, ...vec.rows.map((r) => r.sim ?? 0)),
    keywordHits: fts.rows.length,
  };
}
