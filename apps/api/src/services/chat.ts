import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { withUser } from "../db/pool.js";
import { getEmbedder } from "../ingest/embeddings.js";
import { HttpError } from "../middleware/errors.js";
import { AnswerServiceError, generateAnswer } from "../rag/answer.js";
import { retrieve } from "../rag/retrieve.js";
import type { AnswerPayload, RetrievedChunk } from "../rag/types.js";
import { payloadToText, verifyClaims } from "../rag/verify.js";

export interface MessageDto {
  id: string;
  role: "user" | "assistant";
  content: string;
  payload: AnswerPayload | null;
  stale: boolean;
  createdAt: string;
}

const NOT_FOUND_TEXT = "I couldn't find a reliable answer to that in your documents.";

function notFound(reason: NonNullable<AnswerPayload["reason"]>, caveat: string, dropped = 0): AnswerPayload {
  return { status: "not_found", claims: [], citations: [], caveat, droppedClaims: dropped, reason };
}

export async function ask(args: {
  userId: string;
  conversationId: string;
  question: string;
  documentIds?: string[];
}): Promise<{ user: MessageDto; assistant: MessageDto }> {
  const { userId, conversationId, question } = args;

  // 1) Conversation context (short transaction, released before slow work)
  const ctx = await withUser(userId, async (db) => {
    const conv = await db.query<{ title: string }>("SELECT title FROM conversations WHERE id = $1", [conversationId]);
    if (conv.rowCount === 0) throw new HttpError(404, "Conversation not found");
    const readyDocs = await db.query<{ n: number }>("SELECT count(*) AS n FROM documents WHERE status = 'ready'");
    // Previous answers go back to the model only if all their sources are still current: no stale facts.
    const hist = await db.query<{ role: "user" | "assistant"; content: string; stale: boolean }>(
      `SELECT m.role, m.content,
              EXISTS (SELECT 1 FROM message_sources s WHERE s.message_id = m.id AND s.document_id IS NULL) AS stale
       FROM messages m WHERE m.conversation_id = $1 ORDER BY m.created_at DESC LIMIT 6`,
      [conversationId],
    );
    return {
      title: conv.rows[0]!.title,
      readyDocs: readyDocs.rows[0]?.n ?? 0,
      history: hist.rows.reverse().filter((m) => !m.stale).map((m) => ({ role: m.role, text: m.content })),
    };
  });

  let payload: AnswerPayload;
  let sourcesUsed: RetrievedChunk[] = [];

  if (ctx.readyDocs === 0) {
    payload = notFound("no_documents", "You don't have any processed documents yet. Upload one and wait until it shows as ready.");
  } else {
    // Short follow-ups ("and the penalty?") are retrieved together with the previous question.
    const prevQ = [...ctx.history].reverse().find((h) => h.role === "user")?.text;
    const wordCount = question.trim().split(/\s+/).length;
    const retrievalText = prevQ && wordCount < 8 ? `${prevQ} ${question}` : question;

    const queryVector = await getEmbedder().embedQuery(retrievalText);
    const found = await withUser(userId, (db) =>
      retrieve(db, { queryVector, queryText: retrievalText, documentIds: args.documentIds, topK: config.RETRIEVE_TOP_K }),
    );

    if (found.chunks.length === 0 || (found.bestSimilarity < config.MIN_SIMILARITY && found.keywordHits === 0)) {
      payload = notFound("low_relevance", NOT_FOUND_TEXT);
    } else {
      sourcesUsed = found.chunks;
      const model = await generateAnswer({ question, sources: found.chunks, history: ctx.history });
      const verified = verifyClaims(model.claims, new Map(found.chunks.map((c, i) => [i + 1, c])));

      if (model.status === "not_found" || verified.claims.length === 0) {
        payload = notFound(
          verified.dropped > 0 ? "unverified" : "model_declined",
          model.caveat && model.status === "not_found" ? `${NOT_FOUND_TEXT} ${model.caveat}` : NOT_FOUND_TEXT,
          verified.dropped,
        );
      } else {
        const droppedNote = verified.dropped > 0 ? "Some statements were removed because their evidence could not be verified in your documents." : undefined;
        const caveat = [model.caveat, droppedNote].filter(Boolean).join(" ") || undefined;
        payload = { status: "answered", claims: verified.claims, citations: verified.citations, caveat, droppedClaims: verified.dropped };
      }
    }
  }

  // 3) Persist question + answer together (no dangling question if the LLM call failed above)
  const userMsgId = randomUUID();
  const assistantMsgId = randomUUID();
  const text = payloadToText(payload);
  const docIds = [...new Set(payload.citations.map((c) => c.documentId))];

  return withUser(userId, async (db) => {
    // Lock cited documents: if one was deleted/replaced while we were answering, discard the answer
    // instead of storing text taken from a document that no longer exists.
    if (docIds.length) {
      const live = await db.query<{ id: string }>(
        "SELECT id FROM documents WHERE id = ANY($1::uuid[]) AND status = 'ready' FOR SHARE",
        [docIds],
      );
      if (live.rowCount !== docIds.length) {
        throw new HttpError(409, "Your documents changed while answering. Please ask again.");
      }
    }
    const stillThere = await db.query("SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE", [conversationId]);
    if (stillThere.rowCount === 0) throw new HttpError(404, "Conversation not found");

    const u = await db.query<{ created_at: string }>(
      "INSERT INTO messages (id, user_id, conversation_id, role, content) VALUES ($1, $2, $3, 'user', $4) RETURNING created_at",
      [userMsgId, userId, conversationId, question],
    );
    const a = await db.query<{ created_at: string }>(
      `INSERT INTO messages (id, user_id, conversation_id, role, content, payload, reply_to)
       VALUES ($1, $2, $3, 'assistant', $4, $5, $6) RETURNING created_at`,
      [assistantMsgId, userId, conversationId, text, JSON.stringify(payload), userMsgId],
    );
    for (const id of docIds) {
      const c = payload.citations.find((x) => x.documentId === id)!;
      await db.query(
        "INSERT INTO message_sources (message_id, user_id, document_id, doc_name, doc_version) VALUES ($1, $2, $3, $4, $5)",
        [assistantMsgId, userId, id, c.docName, c.docVersion],
      );
    }
    await db.query(
      `UPDATE conversations SET updated_at = now(), title = CASE WHEN title = 'New chat' THEN $2 ELSE title END WHERE id = $1`,
      [conversationId, question.slice(0, 60)],
    );
    void sourcesUsed;
    return {
      user: { id: userMsgId, role: "user" as const, content: question, payload: null, stale: false, createdAt: u.rows[0]!.created_at },
      assistant: { id: assistantMsgId, role: "assistant" as const, content: text, payload, stale: false, createdAt: a.rows[0]!.created_at },
    };
  });
}

export { AnswerServiceError };
