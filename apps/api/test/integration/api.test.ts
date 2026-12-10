/**
 * End-to-end tests against a REAL Postgres (pgvector) with row-level security.
 * Needs DATABASE_URL (app_user) and MIGRATION_DATABASE_URL (owner) + APP_DB_PASSWORD, see `npm run test:integration`.
 * The LLM is mocked (we test our pipeline, not the model); embeddings use the offline hash embedder.
 */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RetrievedChunk } from "../../src/rag/types.js";

vi.mock("../../src/rag/answer.js", async (orig) => {
  const actual = await orig<typeof import("../../src/rag/answer.js")>();
  return { ...actual, generateAnswer: vi.fn() };
});

import { createApp } from "../../src/app.js";
import { pool, withUser } from "../../src/db/pool.js";
import { migrate } from "../../src/db/migrate.js";
import { generateAnswer } from "../../src/rag/answer.js";
import type { Server } from "node:http";

const mockedAnswer = vi.mocked(generateAnswer);
const here = path.dirname(fileURLToPath(import.meta.url));
const pdfFixture = readFileSync(path.join(here, "..", "fixtures", "service-agreement.pdf"));

let server: Server;
let base: string;
let owner: pg.Client; // superuser connection: bypasses RLS, used only to assert what is physically in the DB

class Client {
  cookie = "";
  async call(method: string, url: string, opts: { json?: unknown; form?: FormData; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (this.cookie) headers.cookie = this.cookie;
    if (opts.json !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(base + url, { method, headers, body: opts.form ?? (opts.json !== undefined ? JSON.stringify(opts.json) : undefined) });
    const sc = res.headers.get("set-cookie");
    if (sc?.startsWith("sid=")) this.cookie = sc.split(";")[0]!;
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null };
  }
  async register(email: string) {
    const r = await this.call("POST", "/api/auth/register", { json: { email, password: "correct-horse-battery" } });
    expect(r.status).toBe(201);
  }
  async upload(name: string, data: Buffer | string, replaces?: string) {
    const form = new FormData();
    form.append("file", new Blob([typeof data === "string" ? data : new Uint8Array(data)]), name);
    if (replaces) form.append("replaces", replaces);
    return this.call("POST", "/api/documents", { form });
  }
  async waitReady(id: string) {
    for (let i = 0; i < 100; i++) {
      const { body } = await this.call("GET", "/api/documents");
      const doc = body.documents.find((d: any) => d.id === id);
      if (doc && doc.status !== "processing") return doc;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("document did not finish processing");
  }
  async newConversation(): Promise<string> {
    return (await this.call("POST", "/api/conversations")).body.conversation.id;
  }
  ask(conv: string, question: string, documentIds?: string[]) {
    return this.call("POST", `/api/conversations/${conv}/messages`, { json: { question, documentIds } });
  }
}

const uniq = () => `u${Date.now()}${Math.floor(Math.random() * 1e6)}@example.com`;

/** Mock LLM that quotes the first words of the top source: simulates a well-behaved model. */
function honestModel() {
  mockedAnswer.mockImplementation(async ({ sources }: { sources: RetrievedChunk[] }) => {
    const s = sources[0]!;
    const quote = s.content.replace(/\s+/g, " ").slice(0, 60);
    return { status: "answered", claims: [{ text: "According to the document: " + quote, citations: [{ source: 1, quote }] }] };
  });
}

beforeAll(async () => {
  await migrate({ ownerUrl: process.env.MIGRATION_DATABASE_URL, appPassword: process.env.APP_DB_PASSWORD });
  owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await owner.connect();
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  await owner?.end();
  await pool.end();
});

beforeEach(() => {
  mockedAnswer.mockReset();
  honestModel();
});

describe("tenant isolation (row level security)", () => {
  it("hides rows from other users and from sessions with no user context, and blocks cross-user writes", async () => {
    const a = new Client(), b = new Client();
    await a.register(uniq());
    await b.register(uniq());
    const { id: idA } = (await a.call("GET", "/api/auth/me")).body.user ? { id: "" } : { id: "" };
    void idA;
    const { rows: users } = await owner.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC LIMIT 2");
    const [userB, userA] = [users[0]!.id, users[1]!.id];

    await withUser(userA, (db) =>
      db.query(
        "INSERT INTO documents (user_id, name, mime, size_bytes, content_hash, status) VALUES ($1, 'secret.txt', 'txt', 1, 'h', 'ready')",
        [userA],
      ),
    );
    expect((await withUser(userA, (db) => db.query("SELECT 1 FROM documents"))).rowCount).toBe(1);
    expect((await withUser(userB, (db) => db.query("SELECT 1 FROM documents"))).rowCount).toBe(0);
    // A connection with no app.user_id at all sees nothing (fail closed)
    const raw = await pool.query("SELECT 1 FROM documents");
    expect(raw.rowCount).toBe(0);
    // B cannot forge a row for A
    await expect(
      withUser(userB, (db) =>
        db.query("INSERT INTO documents (user_id, name, mime, size_bytes, content_hash, status) VALUES ($1, 'x', 'txt', 1, 'h2', 'ready')", [userA]),
      ),
    ).rejects.toThrow(/row-level security/);
    // B cannot update/delete A's rows
    expect((await withUser(userB, (db) => db.query("DELETE FROM documents"))).rowCount).toBe(0);
  });

  it("the runtime role is not able to bypass RLS", async () => {
    const { rows } = await pool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});

describe("auth & request security", () => {
  it("rejects bad credentials, requires auth, and blocks cross-origin state changes", async () => {
    const c = new Client();
    const email = uniq();
    await c.register(email);
    expect((await new Client().call("GET", "/api/documents")).status).toBe(401);
    expect((await new Client().call("POST", "/api/auth/login", { json: { email, password: "wrong-password-123" } })).status).toBe(401);
    const ok = new Client();
    expect((await ok.call("POST", "/api/auth/login", { json: { email: email.toUpperCase(), password: "correct-horse-battery" } })).status).toBe(200);
    expect((await ok.call("GET", "/api/auth/me")).body.user.email).toBe(email);
    const csrf = await c.call("POST", "/api/conversations", { headers: { origin: "http://evil.example" } });
    expect(csrf.status).toBe(403);
    expect((await c.call("POST", "/api/auth/register", { json: { email: "short@example.com", password: "short" } })).status).toBe(400);
  });

  it("stores session tokens only as hashes", async () => {
    const c = new Client();
    await c.register(uniq());
    const token = c.cookie.split("=")[1]!;
    const { rows } = await owner.query("SELECT 1 FROM sessions WHERE encode(token_hash, 'escape') = $1", [token]);
    expect(rows).toHaveLength(0);
  });
});

describe("documents: ingestion, tables, versions", () => {
  it("rejects unsupported and spoofed files", async () => {
    const c = new Client();
    await c.register(uniq());
    expect((await c.upload("malware.exe", "MZ")).status).toBe(415);
    expect((await c.upload("fake.pdf", "definitely not a pdf")).status).toBe(415);
    expect((await c.upload("old.doc", "x")).status).toBe(415);
  });

  it("ingests a real PDF with a table, answers with page-level citations, and refuses duplicates", async () => {
    const c = new Client();
    await c.register(uniq());
    const up = await c.upload("service-agreement.pdf", pdfFixture);
    expect(up.status).toBe(202);
    const doc = await c.waitReady(up.body.document.id);
    expect(doc).toMatchObject({ status: "ready", version: 1, page_count: 3 });
    expect((await c.upload("copy.pdf", pdfFixture)).status).toBe(409);

    mockedAnswer.mockImplementationOnce(async ({ sources }) => {
      const idx = sources.findIndex((s) => s.kind === "table");
      expect(idx).toBeGreaterThanOrEqual(0);
      return {
        status: "answered",
        claims: [{ text: "Premium Support costs 60.00 USD per seat per month.", citations: [{ source: idx + 1, quote: "Premium Support | per seat | 60.00" }] }],
      };
    });
    const conv = await c.newConversation();
    const r = await c.ask(conv, "How much does premium support cost per month?");
    expect(r.status).toBe(200);
    const payload = r.body.assistant.payload;
    expect(payload.status).toBe("answered");
    expect(payload.claims[0].flags).toEqual([]);
    expect(payload.citations[0]).toMatchObject({ docName: "service-agreement.pdf", docVersion: 1, pageStart: 1, pageEnd: 2, quote: "Premium Support | per seat | 60.00" });
  });

  it("a re-uploaded version fully replaces the old one: old content is gone and never retrieved", async () => {
    const c = new Client();
    await c.register(uniq());
    const v1 = await c.upload("policy.txt", "# Fees\n\nThe late payment fee is 5% per month on overdue invoices.");
    await c.waitReady(v1.body.document.id);
    const v2 = await c.upload("policy.txt", "# Fees\n\nThe late payment fee is 8% per month on overdue invoices.");
    const ready2 = await c.waitReady(v2.body.document.id);
    expect(ready2.version).toBe(2);

    const list = (await c.call("GET", "/api/documents")).body.documents.filter((d: any) => d.name === "policy.txt");
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(v2.body.document.id);

    const { rows } = await owner.query("SELECT 1 FROM chunks WHERE document_id = $1", [v1.body.document.id]);
    expect(rows).toHaveLength(0); // old version physically gone, not just hidden
    const stale = await owner.query("SELECT 1 FROM chunks WHERE content LIKE '%late payment fee is 5%'");
    expect(stale.rows).toHaveLength(0);

    let seen: RetrievedChunk[] = [];
    mockedAnswer.mockImplementationOnce(async ({ sources }) => {
      seen = sources;
      return { status: "not_found", claims: [] };
    });
    const conv = await c.newConversation();
    await c.ask(conv, "What is the late payment fee?");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.content.includes("5%"))).toBe(true);
    expect(seen.some((s) => s.content.includes("8%"))).toBe(true);
  });

  it("replacing a document under a different filename works via the explicit replace id", async () => {
    const c = new Client();
    await c.register(uniq());
    const v1 = await c.upload("contract_v1.txt", "Notice period is thirty days under this contract.");
    await c.waitReady(v1.body.document.id);
    const v2 = await c.upload("contract_v2.txt", "Notice period is sixty days under this contract.", v1.body.document.id);
    const d2 = await c.waitReady(v2.body.document.id);
    expect(d2.version).toBe(2);
    const names = (await c.call("GET", "/api/documents")).body.documents.map((d: any) => d.name);
    expect(names).toEqual(["contract_v2.txt"]);
  });

  it("answers already given from a replaced version are flagged stale and not fed back to the model", async () => {
    const c = new Client();
    await c.register(uniq());
    const v1 = await c.upload("terms.txt", "The warranty period is twelve months from the delivery date.");
    await c.waitReady(v1.body.document.id);
    const conv = await c.newConversation();
    const first = await c.ask(conv, "What is the warranty period?");
    expect(first.body.assistant.payload.status).toBe("answered");

    const v2 = await c.upload("terms.txt", "The warranty period is twenty four months from the delivery date.");
    await c.waitReady(v2.body.document.id);

    const msgs = (await c.call("GET", `/api/conversations/${conv}`)).body.messages;
    expect(msgs.find((m: any) => m.role === "assistant").stale).toBe(true);

    let history: unknown[] = [];
    mockedAnswer.mockImplementationOnce(async (args) => {
      history = args.history;
      return { status: "not_found", claims: [] };
    });
    await c.ask(conv, "And what about returns?");
    expect(JSON.stringify(history)).not.toContain("twelve");
  });
});

describe("answer integrity", () => {
  it("removes statements whose quote is not in the sources, and says so instead of guessing", async () => {
    const c = new Client();
    await c.register(uniq());
    const d = await c.upload("faq.txt", "Refunds are processed within fourteen days of the request.");
    await c.waitReady(d.body.document.id);
    const conv = await c.newConversation();

    mockedAnswer.mockImplementationOnce(async () => ({
      status: "answered",
      claims: [{ text: "Refunds take 3 days.", citations: [{ source: 1, quote: "Refunds are processed within three days" }] }],
    }));
    const r = await c.ask(conv, "How long do refunds take?");
    expect(r.body.assistant.payload).toMatchObject({ status: "not_found", reason: "unverified", droppedClaims: 1, claims: [] });
    expect(r.body.assistant.content).toMatch(/couldn't find a reliable answer/);
  });

  it("does not call the model when nothing relevant exists", async () => {
    const c = new Client();
    await c.register(uniq());
    const conv = await c.newConversation();
    const r = await c.ask(conv, "What is the notice period?");
    expect(r.body.assistant.payload.reason).toBe("no_documents");
    expect(mockedAnswer).not.toHaveBeenCalled();
  });

  it("returns 503 (not a fake answer) when the answer service is down, and stores nothing", async () => {
    const { AnswerServiceError } = await import("../../src/rag/answer.js");
    const c = new Client();
    await c.register(uniq());
    const d = await c.upload("a.txt", "The deposit is two months of rent paid in advance.");
    await c.waitReady(d.body.document.id);
    const conv = await c.newConversation();
    mockedAnswer.mockRejectedValueOnce(new AnswerServiceError("down"));
    expect((await c.ask(conv, "What is the deposit?")).status).toBe(503);
    expect((await c.call("GET", `/api/conversations/${conv}`)).body.messages).toHaveLength(0);
  });
});

describe("privacy between users", () => {
  it("user B can neither see, search, scope to, nor delete user A's documents and chats", async () => {
    const a = new Client(), b = new Client();
    await a.register(uniq());
    await b.register(uniq());
    const d = await a.upload("private.txt", "The merger codename is BLUE HERON and closes in March.");
    const ready = await a.waitReady(d.body.document.id);
    const convA = await a.newConversation();
    await a.ask(convA, "What is the merger codename?");

    expect((await b.call("GET", "/api/documents")).body.documents).toEqual([]);
    expect((await b.call("DELETE", `/api/documents/${ready.id}`)).status).toBe(404);
    expect((await b.call("GET", `/api/conversations/${convA}`)).status).toBe(404);
    expect((await b.call("DELETE", `/api/conversations/${convA}`)).status).toBe(404);

    const convB = await b.newConversation();
    mockedAnswer.mockClear();
    const r = await b.ask(convB, "What is the merger codename?", [ready.id]);
    expect(r.body.assistant.payload.status).toBe("not_found");
    expect(mockedAnswer).not.toHaveBeenCalled();
    expect((await b.ask(convA, "hi")).status).toBe(404);
    // A still has everything
    expect((await a.call("GET", "/api/documents")).body.documents).toHaveLength(1);
  });
});

describe("deletion", () => {
  it("deleting a document removes its chunks AND every answer derived from it (with the question)", async () => {
    const c = new Client();
    await c.register(uniq());
    const d1 = await c.upload("keep.txt", "The office is closed on public holidays and weekends.");
    const d2 = await c.upload("remove.txt", "The server password rotation happens every ninety days.");
    await c.waitReady(d1.body.document.id);
    await c.waitReady(d2.body.document.id);
    const conv = await c.newConversation();

    const q1 = await c.ask(conv, "When is the office closed?", [d1.body.document.id]);
    const q2 = await c.ask(conv, "How often is the password rotated?", [d2.body.document.id]);
    expect(q1.body.assistant.payload.citations[0].docName).toBe("keep.txt");
    expect(q2.body.assistant.payload.citations[0].docName).toBe("remove.txt");

    expect((await c.call("DELETE", `/api/documents/${d2.body.document.id}`)).status).toBe(200);

    const { rows: chunks } = await owner.query("SELECT 1 FROM chunks WHERE document_id = $1", [d2.body.document.id]);
    expect(chunks).toHaveLength(0);
    const { rows: leaked } = await owner.query("SELECT 1 FROM messages WHERE content ILIKE '%password%' OR payload::text ILIKE '%password rotation%'");
    expect(leaked).toHaveLength(0);

    const msgs = (await c.call("GET", `/api/conversations/${conv}`)).body.messages;
    expect(msgs).toHaveLength(2); // the unrelated Q&A survives
    expect(msgs[1].payload.citations[0].docName).toBe("keep.txt");
  });

  it("deleting the account removes all of the user's data", async () => {
    const c = new Client();
    const email = uniq();
    await c.register(email);
    const d = await c.upload("x.txt", "Some content that will be embedded and then erased.");
    await c.waitReady(d.body.document.id);
    const conv = await c.newConversation();
    await c.ask(conv, "What content is there?");
    const { rows } = await owner.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
    const uid = rows[0]!.id;

    expect((await c.call("DELETE", "/api/auth/account", { json: { password: "wrong-password-123" } })).status).toBe(403);
    expect((await c.call("DELETE", "/api/auth/account", { json: { password: "correct-horse-battery" } })).status).toBe(200);
    for (const t of ["documents", "chunks", "conversations", "messages", "message_sources", "sessions"]) {
      const r = await owner.query(`SELECT count(*)::int AS n FROM ${t} WHERE user_id = $1`, [uid]);
      expect(r.rows[0].n, t).toBe(0);
    }
    expect((await c.call("GET", "/api/auth/me")).status).toBe(401);
  });

  it("a document deleted while it is still processing never becomes searchable", async () => {
    const c = new Client();
    await c.register(uniq());
    const up = await c.upload("race.txt", "Temporary content for the race condition test " + "word ".repeat(2000));
    await c.call("DELETE", `/api/documents/${up.body.document.id}`);
    await new Promise((r) => setTimeout(r, 1500));
    const { rows } = await owner.query("SELECT 1 FROM chunks WHERE document_id = $1", [up.body.document.id]);
    expect(rows).toHaveLength(0);
    expect((await c.call("GET", "/api/documents")).body.documents).toEqual([]);
  });
});
