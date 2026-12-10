import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";
import { logger } from "../logger.js";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function notFound(_req: Request, _res: Response, next: NextFunction) {
  next(new HttpError(404, "Not found"));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof ZodError) {
    return void res.status(400).json({ error: "Invalid request", details: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  }
  if (err instanceof multer.MulterError) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "File is too large" : "Invalid upload";
    return void res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: msg });
  }
  // Malformed UUID in a path param etc. (pg error class 22)
  if (typeof err === "object" && err && "code" in err && typeof (err as { code: unknown }).code === "string" && (err as { code: string }).code.startsWith("22")) {
    return void res.status(400).json({ error: "Invalid request" });
  }
  logger.error({ err: (err as Error)?.message, stack: (err as Error)?.stack, path: req.path }, "unhandled error");
  res.status(500).json({ error: "Something went wrong" });
}
