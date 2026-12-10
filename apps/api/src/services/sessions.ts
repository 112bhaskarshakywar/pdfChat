import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { withoutUser } from "../db/pool.js";

export const COOKIE_NAME = "sid";

const hashToken = (token: string) => createHash("sha256").update(token).digest();

export async function createSession(userId: string): Promise<{ token: string; expires: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + config.SESSION_DAYS * 86_400_000);
  await withoutUser((db) =>
    db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [hashToken(token), userId, expires]),
  );
  return { token, expires };
}

export async function resolveSession(token: string): Promise<{ userId: string; email: string } | null> {
  return withoutUser(async (db) => {
    const { rows } = await db.query<{ user_id: string; email: string }>(
      `SELECT s.user_id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [hashToken(token)],
    );
    const row = rows[0];
    return row ? { userId: row.user_id, email: row.email } : null;
  });
}

export async function destroySession(token: string): Promise<void> {
  await withoutUser((db) => db.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]));
}

export function cookieOptions(expires?: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: config.COOKIE_SECURE,
    path: "/",
    ...(expires ? { expires } : {}),
  };
}
