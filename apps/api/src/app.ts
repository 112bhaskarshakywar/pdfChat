import cookieParser from "cookie-parser";
import express from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { pool } from "./db/pool.js";
import { logger } from "./logger.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { originCheck } from "./middleware/security.js";
import { authRouter } from "./routes/auth.js";
import { conversationsRouter } from "./routes/conversations.js";
import { documentsRouter } from "./routes/documents.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // behind one reverse proxy (Next rewrite / load balancer) for correct client IPs

  app.use(helmet());
  app.use(
    pinoHttp({
      logger,
      // metadata only: never request/response bodies
      serializers: { req: (r) => ({ method: r.method, url: r.url?.split("?")[0] }), res: (r) => ({ status: r.statusCode }) },
      autoLogging: { ignore: (req) => req.url === "/api/health" },
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: "100kb" }));
  app.use(originCheck);

  app.get("/api/health", async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  });
  app.use("/api/auth", authRouter);
  app.use("/api/documents", documentsRouter);
  app.use("/api/conversations", conversationsRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
