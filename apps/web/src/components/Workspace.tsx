"use client";

import { useCallback, useEffect, useState } from "react";
import { api, type ConversationDto } from "@/lib/api";
import { Chat } from "./Chat";
import { DocumentsPanel } from "./DocumentsPanel";

export function Workspace({ email, onSignedOut }: { email: string; onSignedOut: () => void }) {
  const [conversations, setConversations] = useState<ConversationDto[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [scope, setScope] = useState<string[]>([]);
  const [hasDocs, setHasDocs] = useState(false);

  const loadConversations = useCallback(async () => {
    setConversations((await api<{ conversations: ConversationDto[] }>("/conversations")).conversations);
  }, []);
  const refreshDocs = useCallback(async () => {
    setHasDocs((await api<{ documents: { status: string }[] }>("/documents")).documents.some((d) => d.status === "ready"));
  }, []);

  useEffect(() => { void loadConversations(); void refreshDocs(); }, [loadConversations, refreshDocs]);

  async function logout() {
    await api("/auth/logout", { method: "POST" });
    onSignedOut();
  }

  async function deleteAccount() {
    const password = prompt("This permanently deletes your account, all documents and all chats.\n\nEnter your password to confirm:");
    if (!password) return;
    try {
      await api("/auth/account", { method: "DELETE", json: { password } });
      onSignedOut();
    } catch (e) {
      alert((e as Error).message);
    }
  }

  async function removeConversation(id: string) {
    if (!confirm("Delete this chat?")) return;
    await api(`/conversations/${id}`, { method: "DELETE" });
    if (active === id) setActive(null);
    await loadConversations();
  }

  return (
    <div className="grid h-screen grid-cols-[320px_1fr]">
      <aside className="flex min-h-0 flex-col border-r border-stone-200 bg-stone-100">
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
          <DocumentsPanel selected={scope} onSelectedChange={setScope} onDocsChanged={() => { void refreshDocs(); void loadConversations(); }} />
          <section aria-label="Chats">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-stone-500">Chats</h2>
              <button onClick={() => setActive(null)} className="text-xs underline">New chat</button>
            </div>
            <ul className="mt-2 space-y-1">
              {conversations.map((c) => (
                <li key={c.id} className={`group flex items-center rounded px-2 py-1 text-sm ${active === c.id ? "bg-white shadow-sm" : "hover:bg-stone-200"}`}>
                  <button className="min-w-0 flex-1 truncate text-left" onClick={() => setActive(c.id)}>{c.title}</button>
                  <button aria-label="Delete chat" className="hidden text-xs text-stone-500 hover:text-red-700 group-hover:block" onClick={() => void removeConversation(c.id)}>✕</button>
                </li>
              ))}
            </ul>
          </section>
        </div>
        <footer className="border-t border-stone-200 p-3 text-xs text-stone-600">
          <p className="truncate">{email}</p>
          <div className="mt-1 flex gap-3">
            <button className="underline" onClick={() => void logout()}>Sign out</button>
            <button className="text-red-700 underline" onClick={() => void deleteAccount()}>Delete account</button>
          </div>
        </footer>
      </aside>
      <main className="min-h-0">
        <Chat
          conversationId={active} scope={scope} hasDocs={hasDocs}
          onConversationCreated={(id) => { setActive(id); void loadConversations(); }}
        />
      </main>
    </div>
  );
}
