import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { config } from "../config.js";
import { HttpError } from "../middleware/errors.js";
import { requireAuth, uploadLimiter } from "../middleware/security.js";
import { createDocument, deleteDocument, listDocuments } from "../services/documents.js";

const upload = multer({
  storage: multer.memoryStorage(), // originals are never written to disk
  limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 4 },
});

const uuid = z.string().uuid();

export const documentsRouter = Router();
documentsRouter.use(requireAuth);

documentsRouter.get("/", async (req, res) => {
  res.json({ documents: await listDocuments(req.user!.id) });
});

documentsRouter.post("/", uploadLimiter, upload.single("file"), async (req, res) => {
  if (!req.file) throw new HttpError(400, "No file uploaded");
  const replacesId = req.body?.replaces ? uuid.parse(req.body.replaces) : undefined;
  const document = await createDocument({
    userId: req.user!.id,
    filename: req.file.originalname,
    buffer: req.file.buffer,
    replacesId,
  });
  res.status(202).json({ document });
});

documentsRouter.delete("/:id", async (req, res) => {
  const ok = await deleteDocument(req.user!.id, uuid.parse(req.params.id));
  if (!ok) throw new HttpError(404, "Document not found");
  res.json({ ok: true });
});
