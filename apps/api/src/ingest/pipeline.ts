import { config } from "../config.js";
import { toVector, withUser } from "../db/pool.js";
import { logger } from "../logger.js";
import { chunkBlocks } from "./chunker.js";
import { getEmbedder } from "./embeddings.js";
import { detectKind, extract } from "./extract.js";
import { IngestError, type Chunk } from "./types.js";

export interface IngestJob {
  userId: string;
  documentId: string;
  filename: string;
  buffer: Buffer;
}

/** Text that is embedded: raw content plus doc/section context so "Section 4.2" queries can match. */
export const embeddingText = (docName: string, c: Pick<Chunk, "section" | "content">) =>
  `${docName}${c.section ? ` - ${c.section}` : ""}\n${c.content}`;

export async function runIngest(job: IngestJob): Promise<void> {
  const started = Date.now();
  try {
    const kind = detectKind(job.filename, job.buffer);
    const extracted = await extract(kind, job.buffer);
    const chunks = chunkBlocks(extracted.blocks);
    if (chunks.length === 0) throw new IngestError("No text was found in this document.");
    if (chunks.length > config.MAX_CHUNKS_PER_DOC) {
      throw new IngestError(`This document is too large (${chunks.length} sections; limit ${config.MAX_CHUNKS_PER_DOC}).`);
    }

    const vectors = await getEmbedder().embedPassages(chunks.map((c) => embeddingText(job.filename, c)));
    await publish(job, chunks, vectors, extracted.pageCount);
    logger.info({ documentId: job.documentId, chunks: chunks.length, ms: Date.now() - started }, "ingest ok");
  } catch (err) {
    const userMessage = err instanceof IngestError ? err.message : "Processing failed. Please try again or upload a different file.";
    if (!(err instanceof IngestError)) logger.error({ documentId: job.documentId, err: String(err) }, "ingest failed");
    await markFailed(job, userMessage);
  } finally {
    job.buffer = Buffer.alloc(0); // drop the uploaded bytes ASAP; we never persist originals
  }
}

async function markFailed(job: IngestJob, message: string) {
  await withUser(job.userId, (db) =>
    db.query("UPDATE documents SET status = 'failed', error = $2 WHERE id = $1 AND status = 'processing'", [job.documentId, message]),
  ).catch((e) => logger.error({ err: String(e) }, "could not mark document failed"));
}

/**
 * Atomic swap: in ONE transaction the new chunks are written, any previous version is deleted
 * (cascading its chunks) and the new document becomes the single 'ready' one. A query therefore
 * sees either the complete old version or the complete new version, never a mix, never both.
 */
async function publish(job: IngestJob, chunks: Chunk[], vectors: number[][], pageCount: number | null) {
  await withUser(job.userId, async (db) => {
    const self = await db.query<{ id: string; name: string; replaces_id: string | null }>(
      "SELECT id, name, replaces_id FROM documents WHERE id = $1 AND status = 'processing' FOR UPDATE",
      [job.documentId],
    );
    const doc = self.rows[0];
    if (!doc) return; // deleted while processing: discard silently

    const predecessors = await db.query<{ id: string; version: number }>(
      `SELECT id, version FROM documents
       WHERE status = 'ready' AND id <> $1 AND (id = $2 OR lower(name) = lower($3))
       FOR UPDATE`,
      [doc.id, doc.replaces_id, doc.name],
    );
    const nextVersion = predecessors.rows.reduce((m, r) => Math.max(m, r.version), 0) + 1;
    if (predecessors.rows.length) {
      await db.query("DELETE FROM documents WHERE id = ANY($1::uuid[])", [predecessors.rows.map((r) => r.id)]);
    }

    for (let i = 0; i < chunks.length; i += 100) {
      const part = chunks.slice(i, i + 100);
      await db.query(
        `INSERT INTO chunks (user_id, document_id, ord, kind, section, page_start, page_end, content, embedding)
         SELECT $1::uuid, $2::uuid, t.ord, t.kind, t.section, t.ps, t.pe, t.content, t.emb::vector
         FROM unnest($3::int[], $4::text[], $5::text[], $6::int[], $7::int[], $8::text[], $9::text[])
           AS t(ord, kind, section, ps, pe, content, emb)`,
        [
          job.userId,
          doc.id,
          part.map((c) => c.ord),
          part.map((c) => c.kind),
          part.map((c) => c.section),
          part.map((c) => c.pageStart),
          part.map((c) => c.pageEnd),
          part.map((c) => c.content),
          vectors.slice(i, i + 100).map(toVector),
        ],
      );
    }

    await db.query(
      `UPDATE documents
         SET status = 'ready', version = $2, chunk_count = $3, page_count = $4, ready_at = now(), error = NULL, replaces_id = NULL
       WHERE id = $1`,
      [doc.id, nextVersion, chunks.length, pageCount],
    );
  });
}
