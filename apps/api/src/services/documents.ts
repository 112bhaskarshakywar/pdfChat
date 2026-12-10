import { createHash } from "node:crypto";
import { config } from "../config.js";
import { withUser, type Db } from "../db/pool.js";
import { HttpError } from "../middleware/errors.js";
import { IngestError } from "../ingest/types.js";
import { detectKind } from "../ingest/extract.js";
import { ingestQueue } from "../ingest/queue.js";
import { runIngest } from "../ingest/pipeline.js";

export interface DocumentRow {
  id: string;
  name: string;
  status: "processing" | "ready" | "failed";
  error: string | null;
  version: number;
  page_count: number | null;
  chunk_count: number;
  size_bytes: number;
  created_at: string;
  ready_at: string | null;
  replaces_id: string | null;
}

const COLUMNS = "id, name, status, error, version, page_count, chunk_count, size_bytes, created_at, ready_at, replaces_id";

/** Browsers/multer deliver UTF-8 names as latin1 bytes; undo that, and strip paths/control chars. */
export function sanitizeFilename(raw: string): string {
  let name = raw;
  try {
    const decoded = Buffer.from(raw, "latin1").toString("utf8");
    if (!decoded.includes("�")) name = decoded;
  } catch {
    /* keep raw */
  }
  name = name.split(/[\\/]/).pop() ?? name;
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name.slice(0, 200) || "document";
}

export async function listDocuments(userId: string): Promise<DocumentRow[]> {
  return withUser(userId, async (db) => {
    // Jobs live in this process's memory. If this instance isn't working on a 'processing' document
    // (e.g. after a restart) it can never finish, so surface that instead of spinning forever.
    const stuck = await db.query<{ id: string }>(
      "SELECT id FROM documents WHERE status = 'processing' AND created_at < now() - interval '2 minutes'",
    );
    const dead = stuck.rows.map((r) => r.id).filter((id) => !ingestQueue.active.has(id));
    if (dead.length) {
      await db.query(
        "UPDATE documents SET status = 'failed', error = 'Processing was interrupted. Please upload the file again.' WHERE id = ANY($1::uuid[])",
        [dead],
      );
    }
    const { rows } = await db.query<DocumentRow>(`SELECT ${COLUMNS} FROM documents ORDER BY created_at DESC`);
    return rows;
  });
}

export async function createDocument(args: {
  userId: string;
  filename: string;
  buffer: Buffer;
  replacesId?: string;
}): Promise<DocumentRow> {
  const filename = sanitizeFilename(args.filename);
  try {
    detectKind(filename, args.buffer); // fail fast (sync) on unsupported/mismatched files
  } catch (e) {
    if (e instanceof IngestError) throw new HttpError(415, e.message);
    throw e;
  }
  const hash = createHash("sha256").update(args.buffer).digest("hex");

  const row = await withUser(args.userId, async (db) => {
    const count = await db.query<{ n: number }>("SELECT count(*) AS n FROM documents WHERE status <> 'failed'");
    if ((count.rows[0]?.n ?? 0) >= config.MAX_DOCS_PER_USER) {
      throw new HttpError(409, `Document limit reached (${config.MAX_DOCS_PER_USER}). Delete some documents first.`);
    }
    if (args.replacesId) {
      const target = await db.query("SELECT 1 FROM documents WHERE id = $1 AND status = 'ready'", [args.replacesId]);
      if (target.rowCount === 0) throw new HttpError(404, "The document to replace was not found");
    }
    // Identical bytes already ready => nothing to do (unless explicitly replacing that very doc)
    const dup = await db.query<{ id: string; name: string }>(
      "SELECT id, name FROM documents WHERE status = 'ready' AND content_hash = $1 LIMIT 1",
      [hash],
    );
    if (dup.rows[0] && dup.rows[0].id !== args.replacesId) {
      throw new HttpError(409, `This exact file is already uploaded as "${dup.rows[0].name}".`);
    }
    const ins = await db.query<DocumentRow>(
      `INSERT INTO documents (user_id, name, mime, size_bytes, content_hash, status, replaces_id)
       VALUES ($1, $2, $3, $4, $5, 'processing', $6) RETURNING ${COLUMNS}`,
      [args.userId, filename, filename.split(".").pop()?.toLowerCase() ?? "", args.buffer.length, hash, args.replacesId ?? null],
    );
    return ins.rows[0]!;
  });

  ingestQueue.add(row.id, () => runIngest({ userId: args.userId, documentId: row.id, filename, buffer: args.buffer }));
  return row;
}

/**
 * Hard delete. In one transaction:
 *  1. delete every answer (and the question it answered) that was derived from this document,
 *     because those answers contain text taken from it;
 *  2. delete the document row, which cascades to all of its chunks (and embeddings).
 * We never store original files, so there is nothing else to purge.
 */
export async function deleteDocument(userId: string, documentId: string): Promise<boolean> {
  return withUser(userId, async (db) => {
    const exists = await db.query("SELECT 1 FROM documents WHERE id = $1", [documentId]);
    if (exists.rowCount === 0) return false;
    await purgeAnswersDerivedFrom(db, documentId);
    await db.query("DELETE FROM documents WHERE id = $1", [documentId]);
    return true;
  });
}

export async function purgeAnswersDerivedFrom(db: Db, documentId: string): Promise<void> {
  const msgs = await db.query<{ message_id: string; reply_to: string | null }>(
    `SELECT s.message_id, m.reply_to FROM message_sources s JOIN messages m ON m.id = s.message_id
     WHERE s.document_id = $1`,
    [documentId],
  );
  const ids = msgs.rows.flatMap((r) => (r.reply_to ? [r.message_id, r.reply_to] : [r.message_id]));
  if (ids.length) await db.query("DELETE FROM messages WHERE id = ANY($1::uuid[])", [ids]);
}
