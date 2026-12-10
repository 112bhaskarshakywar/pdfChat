import { Router } from "express";
import { z } from "zod";
import { withoutUser } from "../db/pool.js";
import { HttpError } from "../middleware/errors.js";
import { authLimiter, requireAuth } from "../middleware/security.js";
import { dummyHash, hashPassword, verifyPassword } from "../services/passwords.js";
import { COOKIE_NAME, cookieOptions, createSession, destroySession } from "../services/sessions.js";

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(10, "Password must be at least 10 characters").max(200),
});

export const authRouter = Router();

authRouter.post("/register", authLimiter, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const hash = await hashPassword(password);
  const user = await withoutUser(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id",
      [email, hash],
    );
    return rows[0];
  });
  if (!user) throw new HttpError(409, "An account with this email already exists");
  const { token, expires } = await createSession(user.id);
  res.cookie(COOKIE_NAME, token, cookieOptions(expires)).status(201).json({ user: { email } });
});

authRouter.post("/login", authLimiter, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const row = await withoutUser(async (db) => {
    const { rows } = await db.query<{ id: string; password_hash: string }>(
      "SELECT id, password_hash FROM users WHERE lower(email) = $1",
      [email],
    );
    return rows[0];
  });
  const ok = await verifyPassword(password, row?.password_hash ?? (await dummyHash()));
  if (!row || !ok) throw new HttpError(401, "Incorrect email or password");
  const { token, expires } = await createSession(row.id);
  res.cookie(COOKIE_NAME, token, cookieOptions(expires)).json({ user: { email } });
});

authRouter.post("/logout", async (req, res) => {
  const token = req.cookies?.[COOKIE_NAME] as string | undefined;
  if (token) await destroySession(token);
  res.clearCookie(COOKIE_NAME, cookieOptions()).json({ ok: true });
});

authRouter.get("/me", requireAuth, (req, res) => {
  res.json({ user: { email: req.user!.email } });
});

// Deletes the account and, via ON DELETE CASCADE, every document, chunk, conversation and session.
authRouter.delete("/account", requireAuth, async (req, res) => {
  const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
  const row = await withoutUser(async (db) => {
    const { rows } = await db.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [req.user!.id]);
    return rows[0];
  });
  if (!row || !(await verifyPassword(password, row.password_hash))) throw new HttpError(403, "Incorrect password");
  await withoutUser((db) => db.query("DELETE FROM users WHERE id = $1", [req.user!.id]));
  res.clearCookie(COOKIE_NAME, cookieOptions()).json({ ok: true });
});
