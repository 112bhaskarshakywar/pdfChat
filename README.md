# Chat With Your Documents

Sign up, upload your own PDFs / Word files / text, and ask questions. Every answer shows the exact passage it came from, or tells you the documents don't say. Built from scratch (no RAG framework or template): Express + Postgres/pgvector + Next.js.

> **Status, stated honestly.** Verified in the build environment: typecheck, production build of both apps, 24 unit tests, 16 integration tests against real Postgres 16 + pgvector (RLS, versioning, deletion, CSRF, account deletion), a real multi-page PDF with a table, and a full-stack smoke test through the Next proxy.
> **Not verified here** (no Docker daemon, no model download, no real LLM key in the sandbox): `docker compose up` itself, the local embedding model download, and a live call to Claude. The code paths exist and are typed; the integration tests mock the LLM and use the offline hash embedder. First thing to do on your machine: run the **Smoke checklist** below.

## Run it

### Option A: one command (Docker)
```bash
cp .env.example .env        # then set ANTHROPIC_API_KEY and change the two passwords
docker compose up --build
```
Open http://localhost:3000. First start downloads the embedding model (~120 MB, cached in a volume); the first upload is slow until it finishes.

### Option B: local dev (Node >= 22.9, Postgres 16 with pgvector)
```bash
cp .env.example .env        # set ANTHROPIC_API_KEY; DATABASE URLs must point to your Postgres
docker compose up -d db     # or use your own Postgres that has the `vector` extension
npm install
npm run db:migrate          # creates schema + the restricted `app_user` role
npm run dev                 # api :4000, web :3000
```
Offline/dev without downloading the model: `EMBEDDINGS=hash` (lexical only, weak: for tests).

### Tests
```bash
npm test                    # unit tests, no database needed
npm run test:integration    # needs Postgres+pgvector and the .env above (MIGRATION_DATABASE_URL, DATABASE_URL, APP_DB_PASSWORD)
npm run typecheck && npm run build
```

### Smoke checklist (5 minutes, on a machine with Docker + an API key)
1. Register two accounts in two browsers. Upload a PDF with a table to account A. Account B sees nothing.
2. Ask A a question whose answer is in the table. Click the `[1]` chip: the highlighted passage and page must match.
3. Ask something the document does not contain: you must get "couldn't find a reliable answer", not a guess.
4. Upload a changed file with the same name: the list shows one document, `v2`; re-ask: the new value is used. The earlier answer is marked "older version".
5. Delete the document: it disappears and so do the answers that cited it.

## How it works

```
Browser ──/api/*──▶ Next.js (rewrite proxy, same origin) ──▶ Express API ──▶ Postgres 16 + pgvector
                                                              │  ├─ auth (scrypt, hashed session tokens)
                                                              │  ├─ ingest queue: extract → chunk → embed → atomic publish
                                                              │  └─ chat: embed query → hybrid retrieve → Claude → VERIFY → store
                                                              └─ Anthropic API (answer generation only)
```

**Ingestion** (`apps/api/src/ingest`)
- `pdfLayout.ts`: works on text positions from pdfjs. Groups into lines, splits cells on wide gaps, detects tables (runs of multi-cell lines), aligns cells to header columns (handles empty cells), merges tables that continue across pages, drops repeating headers/footers/page numbers, detects headings by font size.
- DOCX via mammoth to HTML (tables kept), TXT, Markdown (tables, headings).
- `chunker.ts`: structure-aware. Heading path is kept as `section`; tables are split by rows with the **header repeated in every chunk**; text chunks ~900 chars with small overlap; page range per chunk.
- Embeddings: `multilingual-e5-small` locally (384 dims, runs in-process, so document text is never sent to a third party for embedding; also handles Hindi and other languages).
- Scanned PDFs (no text layer) are **rejected with a clear message**, not silently indexed as empty.

**Answering** (`apps/api/src/rag`)
1. Hybrid retrieval: pgvector cosine + Postgres full-text, merged with Reciprocal Rank Fusion. Exact terms (clause numbers, IDs) and paraphrases are both covered.
2. Relevance gate: if nothing is semantically or lexically close, the model is never called.
3. Claude must answer through a forced tool call: a list of claims, each with **verbatim quotes** and a source number.
4. **Verification** (`verify.ts`): each quote must exist in the retrieved text (tolerant of punctuation/markdown, not of wording). Claims without a verifiable quote are removed. Numbers in a claim that are absent from its quote are flagged in the UI. If nothing survives, the user gets "couldn't find a reliable answer". The stored citation is the exact span copied from the document, not the model's rendition.

## How each early-user concern is handled

| What users said | What the product does |
|---|---|
| Wrong answer is worse than none; show where it came from | Verified verbatim quotes, click-through to the highlighted passage with doc, version, page, section; unverifiable claims removed; refusal path |
| Documents are private | Postgres **row-level security** on every user table (`FORCE RLS`, runtime role is non-owner, no BYPASSRLS), set per transaction; fails closed with no user context; originals never stored; no content in logs; hashed session tokens; CSRF origin check |
| Newer version must win | One `ready` doc per (user, filename) enforced by a unique index; new upload is published in **one transaction** that deletes the old version and its chunks. Optional explicit "Upload new version" for renamed files. Old answers are flagged "older version" and not fed back to the model |
| Long PDFs full of tables | Position-based table reconstruction, cross-page merge, header-repeating table chunks, 600-page cap |
| Documents written by others (untrusted) | Prompt-injection hardening: text only inside data blocks with defanged delimiters, system prompt says sources are untrusted, output only via forced structured tool call, UI renders plain text only (no links/images/markdown), quotes must exist verbatim |
| Delete means gone | Hard delete of chunks **and** every answer (plus its question) derived from the document; account deletion cascades everything; tests assert rows are physically absent |

## Decisions and trade-offs

- **RLS over "remember to add WHERE user_id".** A forgotten filter in application code is the most likely privacy bug; the database makes it impossible. Cost: every query runs in a transaction with `set_config`.
- **Exact vector search, no ANN index.** Approximate indexes combined with per-user filters can silently return fewer/wrong results. One user's corpus is small enough for an exact scan. Revisit past ~100k chunks per user.
- **Local embeddings, remote LLM.** Embeddings see all document text, so they stay in-process. Only the top retrieved passages go to Claude. Trade-off: heavier container, slower first run.
- **Verify, don't trust.** Costs some recall (a correct claim with a slightly misquoted source is dropped) in exchange for never showing an unsupported statement. Tune toward the stricter side on purpose.
- **No streaming.** Verification needs the complete structured answer, so the UI shows a status line instead of tokens.
- **In-process job queue.** Simple and correct for a single instance (stuck jobs are failed visibly after a restart). Original bytes are held in memory only while processing.
- **Same-origin proxy via Next rewrites.** First-party `SameSite=Lax` cookie, no CORS surface.

## What I chose not to build (and why)
- **OCR for scanned PDFs.** Needs a vision/OCR step and its own accuracy story; v1 refuses scans loudly instead of guessing.
- **Email verification / password reset / SSO.** Auth is real (scrypt, rate limits, hashed sessions) but minimal; reset needs an email provider.
- **Sharing/teams, per-doc permissions.** Not asked; RLS design extends to org-level policies later.
- **Streaming, reranker model, neighbor-chunk expansion, query rewriting by LLM.** Each is a quality/latency upgrade, not a correctness need for v1.
- **Original file storage / "view PDF" with highlight.** Would make delete and privacy harder; citations show the extracted passage instead.
- **.doc, .xlsx, .pptx, images, CSV.**

## Biggest risks
1. **PDF table extraction is heuristic.** Multi-column page layouts can be mistaken for tables; merged cells and nested headers are flattened. The quote check guarantees text fidelity to what was *extracted*, not that extraction preserved meaning. Mitigation to build: show the source page image next to the quote.
2. **Verbatim quote ≠ correct reading.** A true quote can still be misread (wrong table row, outdated clause). Users must be able to click through; the UI makes that the default.
3. **Prompt injection is mitigated, not solved.** The strongest defenses are structural (forced tool output, plain-text rendering, quote verification), not the prompt wording.
4. **Retrieval misses.** If the right chunk isn't retrieved, the system says "not found", which is safe but can look like the document lacks the answer. Needs evaluation on real user documents (I only tested on small fixtures).
5. **Single-process ingestion and in-memory buffers**: a crash loses in-flight uploads (shown as failed, user re-uploads); large concurrent uploads can pressure memory.
6. **Deletion physicality.** Rows are deleted, but Postgres backups/WAL retain data until they rotate; state this in a privacy policy. LLM provider retention is governed by the provider's terms.
7. **Hostile files**: parsers (pdfjs, mammoth) run in the API process. Production should isolate them in a sandboxed worker with CPU/memory/time limits.

## Next steps (for the next engineer or AI)
Pick in this order:
1. Run the **Smoke checklist** with a real key; fix anything the sandbox couldn't reveal (Docker build, model download path/permissions for the `node` user in `/models`: if it fails, `chown` the volume or set `MODELS_DIR`).
2. Build a small **evaluation set** (questions + expected passages) and a script that reports retrieval hit-rate and refusal accuracy; tune `MIN_SIMILARITY`, `RETRIEVE_TOP_K`, chunk size with it.
3. Show the **source page image** (render the PDF page client-side or store per-page PNGs deleted with the document) beside the quote.
4. Move ingestion to a **separate worker + durable queue** (e.g. pg-boss on the same Postgres) with sandboxed parsers; store uploads encrypted, delete on completion.
5. Add **neighbor-chunk expansion** and a cross-encoder **reranker** for recall.
6. **OCR** path for scans (flag documents as "OCR'd, lower confidence" in citations).
7. Email verification, password reset, session list/revoke, per-user quotas surfaced in the UI.
8. Observability without content: request ids, ingest timings, refusal/unverified-claim rates as quality signals.

## Repo layout
```
apps/api/src
  config.ts, logger.ts, app.ts, index.ts
  db/            pool (withUser + RLS), migrate, migrations/001_init.sql
  middleware/    security (auth, CSRF origin check, rate limits), errors
  routes/        auth, documents, conversations
  services/      passwords, sessions, documents (upload/delete), chat (orchestration)
  ingest/        extract, pdfLayout, chunker, embeddings, pipeline, queue
  rag/           retrieve, answer (prompt + tool schema), verify
apps/api/test    unit tests + fixtures; test/integration = real Postgres
apps/web/src     app/ (page, layout), components/ (AuthForm, DocumentsPanel, Chat, Workspace), lib/api.ts
docs/AI_NOTES.md the AI setup, and where it was wrong
```

## Configuration
See `.env.example`. Secrets only via environment; `.env` is gitignored. Limits (upload size, docs per user, pages, chunks) and retrieval thresholds are env-tunable (`apps/api/src/config.ts`).
