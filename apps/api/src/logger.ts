import { pino } from "pino";

// Privacy: never log request bodies, questions, answers or document text.
// Only metadata (route, status, ids, timings) is logged.
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: ["req.headers.cookie", "req.headers.authorization", "res.headers['set-cookie']"],
});
