# CLAUDE.md: project rules for AI assistants

Product: private "chat with your documents" (RAG). TypeScript monorepo: `apps/api` (Express 5), `apps/web` (Next.js App Router + Tailwind 4), Postgres 16 + pgvector.

## Non-negotiable invariants (do not weaken; tests enforce them)
1. **Tenant isolation lives in the database.** Every user-data table has `FORCE ROW LEVEL SECURITY` keyed on `app.user_id`. All user-data queries go through `withUser(userId, fn)` in `apps/api/src/db/pool.js`. Never connect as the owner/superuser at runtime. Never add a query on user data outside `withUser`.
2. **Answers must be verified.** The model returns claims + verbatim quotes via a forced tool call; `rag/verify.ts` removes any claim whose quote is not in the retrieved text. Never render unverified model text. Never relax this to "mostly matches".
3. **Document text is hostile input.** It is only ever placed inside `<source>` data blocks (delimiters defanged), never in the system prompt, and rendered in the UI as plain text (no markdown/HTML/links/images: that is the exfiltration channel).
4. **One version of a document is searchable.** A new upload swaps in atomically (`ingest/pipeline.ts publish`). Old chunks are deleted, not hidden.
5. **Delete means gone.** `deleteDocument` removes chunks and every answer derived from the document. We never store original files.
6. **No content in logs.** Log metadata only (see `logger.ts`).
7. No secrets in the repo. `.env` is gitignored; `.env.example` has placeholders only.

## Commands
- `npm run dev` (api :4000 + web :3000) · `npm run db:migrate`
- `npm test` (unit, no DB) · `npm run test:integration` (needs Postgres + pgvector, see README)
- `npm run typecheck` · `npm run build`

## Conventions
- ESM + NodeNext: relative imports end in `.js`. Validate all input with zod. Errors for users: `HttpError`; ingest errors safe to show: `IngestError`.
- Add a test for every bug fix. When touching retrieval/verification/RLS/deletion, run the integration tests.
- Embedding dimension is fixed at 384 (`vector(384)`); changing the model means a new migration and re-embedding.
