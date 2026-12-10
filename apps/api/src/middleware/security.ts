import type { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { config } from "../config.js";
import { COOKIE_NAME, resolveSession } from "../services/sessions.js";
import { HttpError } from "./errors.js";

declare module "express-serve-static-core" {
  interface Request {
    user?: { id: string; email: string };
  }
}

/** CSRF defence in depth on top of SameSite=Lax: state-changing requests must come from our own origin. */
export function originCheck(req: Request, _res: Response, next: NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.get("origin");
  if (origin && origin !== config.WEB_ORIGIN) return next(new HttpError(403, "Cross-origin request blocked"));
  next();
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = req.cookies?.[COOKIE_NAME] as string | undefined;
  if (!token) return next(new HttpError(401, "Not signed in"));
  const session = await resolveSession(token);
  if (!session) return next(new HttpError(401, "Session expired"));
  req.user = { id: session.userId, email: session.email };
  next();
}

export const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many attempts. Try again later." },
});

// Per-user limiter for the expensive endpoints (LLM + embeddings).
const perUser = (limit: number, windowMs: number) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => req.user?.id ?? "anon",
    validate: { keyGeneratorIpFallback: false },
    message: { error: "Rate limit reached. Slow down a little." },
  });

export const chatLimiter = perUser(30, 10 * 60_000);
export const uploadLimiter = perUser(30, 60 * 60_000);
