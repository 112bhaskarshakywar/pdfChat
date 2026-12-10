import { Router } from "express";
import { z } from "zod";
import { withUser } from "../db/pool.js";
import { HttpError } from "../middleware/errors.js";
import { chatLimiter, requireAuth } from "../middleware/security.js";
import { AnswerServiceError, ask, type MessageDto } from "../services/chat.js";

const uuid = z.string().uuid();
const askBody = z.object({
  question: z.string().trim().min(1).max(2000),
  documentIds: z.array(z.string().uuid()).max(50).optional(),
});

export const conversationsRouter = Router();
conversationsRouter.use(requireAuth);

conversationsRouter.get("/", async (req, res) => {
  const conversations = await withUser(req.user!.id, async (db) => {
    const { rows } = await db.query("SELECT id, title, updated_at FROM conversations ORDER BY updated_at DESC LIMIT 100");
    return rows;
  });
  res.json({ conversations });
});

conversationsRouter.post("/", async (req, res) => {
  const conversation = await withUser(req.user!.id, async (db) => {
    const { rows } = await db.query("INSERT INTO conversations (user_id, title) VALUES ($1, 'New chat') RETURNING id, title, updated_at", [req.user!.id]);
    return rows[0];
  });
  res.status(201).json({ conversation });
});

conversationsRouter.get("/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const result = await withUser(req.user!.id, async (db) => {
    const conv = await db.query("SELECT id, title FROM conversations WHERE id = $1", [id]);
    if (conv.rowCount === 0) return null;
    const msgs = await db.query<{
      id: string; role: "user" | "assistant"; content: string; payload: MessageDto["payload"]; created_at: string; stale: boolean;
    }>(
      `SELECT m.id, m.role, m.content, m.payload, m.created_at,
              EXISTS (SELECT 1 FROM message_sources s WHERE s.message_id = m.id AND s.document_id IS NULL) AS stale
       FROM messages m WHERE m.conversation_id = $1 ORDER BY m.created_at, m.role DESC`,
      [id],
    );
    return {
      conversation: conv.rows[0],
      messages: msgs.rows.map((m) => ({ id: m.id, role: m.role, content: m.content, payload: m.payload, stale: m.stale, createdAt: m.created_at })),
    };
  });
  if (!result) throw new HttpError(404, "Conversation not found");
  res.json(result);
});

conversationsRouter.delete("/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const n = await withUser(req.user!.id, async (db) => (await db.query("DELETE FROM conversations WHERE id = $1", [id])).rowCount);
  if (!n) throw new HttpError(404, "Conversation not found");
  res.json({ ok: true });
});

conversationsRouter.post("/:id/messages", chatLimiter, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = askBody.parse(req.body);
  try {
    res.json(await ask({ userId: req.user!.id, conversationId: id, question: body.question, documentIds: body.documentIds }));
  } catch (e) {
    if (e instanceof AnswerServiceError) throw new HttpError(503, e.message);
    throw e;
  }
});
