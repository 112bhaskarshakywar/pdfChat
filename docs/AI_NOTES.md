# AI setup

**Tool:** Claude Code (Claude Sonnet 5.5) driving the whole build: scaffolding, code, tests, running Postgres locally, fixing failures.

**Rules given to the AI:** [`CLAUDE.md`](../CLAUDE.md) in the repo root. It encodes the invariants that matter for this product (RLS-only tenant isolation, verified citations, hostile document text, atomic versioning, hard delete, no content in logs). The integration tests enforce each one, so a future AI edit that breaks an invariant fails CI instead of relying on the AI remembering the rule.

**Main prompt (summary):** the take-home brief, plus "build it the way a senior engineer with 10 years of experience would structure it; give all code and a README; if you run out of budget, write the next steps in the README so another AI can continue."

## One place the AI was wrong, and how it was caught

The AI wrote the first version of `rag/answer.ts` and `ingest/extract.ts` from memory of older library APIs:

- `temperature: 0` in the Anthropic `messages.create` call,
- `isEvalSupported: false` in pdfjs `getDocument`,
- `doc.destroy()` on the pdfjs document.

All three are gone or renamed in the current library versions. `npm run typecheck` rejected them immediately (3 compile errors), before anything ran. Fix: removed `temperature`, dropped the option, and destroy via the loading task (`task.destroy()`).

Why it matters beyond the typo: a silent runtime failure in the LLM call or the PDF parser would have shown up as "answers don't work" for users. Strict TypeScript against the real installed versions caught it for free, which is why typecheck is part of the standard command list.

Two smaller AI mistakes caught by tests (both were wrong *tests*, not wrong product code, which is worth saying honestly):

- A test asserted `section === "2. Fee Schedule"`; the real behavior (`Service Agreement > 2. Fee Schedule`, heading hierarchy) was correct and the assertion was wrong.
- A test checked "old version is gone" with `LIKE '%5% per month%'` over the whole table; it matched `1.5% per month` from a different test's PDF. Narrowed to the specific document id and phrase.
