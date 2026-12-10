"use client";

import { useEffect, useRef, useState } from "react";
import { api, type AnswerPayload, type Citation, type MessageDto } from "@/lib/api";

const pageLabel = (c: Citation) =>
  c.pageStart === null ? null : c.pageEnd && c.pageEnd !== c.pageStart ? `pp. ${c.pageStart}-${c.pageEnd}` : `p. ${c.pageStart}`;

function CitationDrawer({ citation, onClose }: { citation: Citation; onClose: () => void }) {
  const { chunkText: t, quoteStart: s, quoteEnd: e } = citation;
  return (
    <aside className="fixed inset-y-0 right-0 z-20 flex w-full max-w-md flex-col border-l border-stone-200 bg-white shadow-xl" aria-label="Source passage">
      <header className="flex items-start justify-between gap-3 border-b border-stone-200 p-4">
        <div className="min-w-0">
          <p className="truncate font-medium">{citation.docName}</p>
          <p className="text-xs text-stone-500">
            Version {citation.docVersion}
            {pageLabel(citation) && ` · ${pageLabel(citation)}`}
            {citation.section && ` · ${citation.section}`}
          </p>
        </div>
        <button onClick={onClose} className="rounded px-2 py-1 text-sm hover:bg-stone-100" aria-label="Close source">✕</button>
      </header>
      <div className="flex-1 overflow-y-auto p-4">
        {/* Plain text only: React escapes everything, so document content can never inject markup. */}
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-stone-700">
          {t.slice(0, s)}
          <mark className="rounded bg-yellow-200 px-0.5 text-stone-900">{t.slice(s, e)}</mark>
          {t.slice(e)}
        </p>
      </div>
      <footer className="border-t border-stone-200 p-3 text-xs text-stone-500">
        The highlighted text is copied verbatim from your document.
      </footer>
    </aside>
  );
}

function Answer({ payload, stale, onOpen }: { payload: AnswerPayload; stale: boolean; onOpen: (c: Citation) => void }) {
  const byN = new Map(payload.citations.map((c) => [c.n, c]));
  if (payload.status === "not_found") {
    return <p className="text-stone-700">{payload.caveat ?? "I couldn't find a reliable answer in your documents."}</p>;
  }
  return (
    <div className="space-y-3">
      {stale && (
        <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
          Based on an older version of a document that has since been replaced. Ask again for an up-to-date answer.
        </p>
      )}
      {payload.claims.map((c, i) => (
        <div key={i}>
          <p>
            {c.text}{" "}
            {c.citations.map((n) => {
              const cit = byN.get(n);
              return cit ? (
                <button key={n} onClick={() => onOpen(cit)} title={`${cit.docName}${pageLabel(cit) ? ", " + pageLabel(cit) : ""}`}
                  className="mx-0.5 rounded bg-stone-200 px-1.5 text-xs font-medium hover:bg-stone-300">
                  {n}
                </button>
              ) : null;
            })}
          </p>
          {c.flags.map((f) => (
            <p key={f} className="mt-1 text-xs text-amber-700">⚠ {f}. Check the source.</p>
          ))}
        </div>
      ))}
      {payload.caveat && <p className="text-sm italic text-stone-600">{payload.caveat}</p>}
      {payload.citations.length > 0 && (
        <ol className="border-t border-stone-200 pt-2 text-xs text-stone-600">
          {payload.citations.map((c) => (
            <li key={c.n}>
              <button className="text-left underline-offset-2 hover:underline" onClick={() => onOpen(c)}>
                [{c.n}] {c.docName} v{c.docVersion}{pageLabel(c) ? `, ${pageLabel(c)}` : ""}{c.section ? `, ${c.section}` : ""}
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function Chat({
  conversationId, scope, onConversationCreated, hasDocs,
}: {
  conversationId: string | null;
  scope: string[];
  onConversationCreated: (id: string) => void;
  hasDocs: boolean;
}) {
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Citation | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const skipLoad = useRef<string | null>(null);

  useEffect(() => {
    setOpen(null);
    setError(null);
    if (!conversationId) return setMessages([]);
    if (skipLoad.current === conversationId) return void (skipLoad.current = null); // just created locally
    let cancelled = false;
    api<{ messages: MessageDto[] }>(`/conversations/${conversationId}`)
      .then((r) => !cancelled && setMessages(r.messages))
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => { cancelled = true; };
  }, [conversationId]);

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, busy]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const question = input.trim();
    if (!question || busy) return;
    setBusy(true);
    setError(null);
    try {
      let id = conversationId;
      if (!id) {
        id = (await api<{ conversation: { id: string } }>("/conversations", { method: "POST" })).conversation.id;
        skipLoad.current = id;
        onConversationCreated(id);
      }
      const r = await api<{ user: MessageDto; assistant: MessageDto }>(`/conversations/${id}/messages`, {
        method: "POST",
        json: { question, documentIds: scope.length ? scope : undefined },
      });
      setMessages((m) => [...m, r.user, r.assistant]);
      setInput("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
        {messages.length === 0 && !busy && (
          <div className="mx-auto mt-16 max-w-md text-center text-stone-500">
            <p className="text-lg text-stone-700">Ask anything about your documents</p>
            <p className="mt-2 text-sm">
              {hasDocs
                ? "Answers always show the exact passage they came from. If your documents don't say, you'll be told so."
                : "Upload a document on the left to get started."}
            </p>
          </div>
        )}
        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="flex justify-end">
              <p className="max-w-[80%] whitespace-pre-wrap rounded-2xl bg-stone-900 px-4 py-2 text-white">{m.content}</p>
            </div>
          ) : (
            <div key={m.id} className="max-w-[85%] rounded-2xl border border-stone-200 bg-white px-4 py-3">
              {m.payload ? <Answer payload={m.payload} stale={m.stale} onOpen={setOpen} /> : <p className="whitespace-pre-wrap">{m.content}</p>}
            </div>
          ),
        )}
        {busy && <p className="text-sm text-stone-500">Searching your documents and checking sources…</p>}
        <div ref={bottom} />
      </div>

      <form onSubmit={send} className="border-t border-stone-200 bg-white p-4">
        {error && <p role="alert" className="mb-2 text-sm text-red-700">{error}</p>}
        <div className="flex gap-2">
          <textarea
            value={input} onChange={(e) => setInput(e.target.value)} rows={1} maxLength={2000}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
            placeholder="Ask a question…"
            className="max-h-40 flex-1 resize-none rounded-md border border-stone-300 px-3 py-2 outline-none focus:border-stone-900"
          />
          <button disabled={busy || !input.trim()} className="rounded-md bg-stone-900 px-4 text-white disabled:opacity-40">Ask</button>
        </div>
      </form>
      {open && <CitationDrawer citation={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
