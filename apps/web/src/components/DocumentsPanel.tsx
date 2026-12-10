"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type DocumentDto } from "@/lib/api";

const STATUS_STYLE: Record<DocumentDto["status"], string> = {
  processing: "bg-amber-100 text-amber-800",
  ready: "bg-emerald-100 text-emerald-800",
  failed: "bg-red-100 text-red-800",
};

export function DocumentsPanel({
  selected, onSelectedChange, onDocsChanged,
}: {
  selected: string[];
  onSelectedChange: (ids: string[]) => void;
  onDocsChanged: () => void;
}) {
  const [docs, setDocs] = useState<DocumentDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const replaceTarget = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDocs((await api<{ documents: DocumentDto[] }>("/documents")).documents);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Poll while anything is still being processed
  const anyProcessing = docs.some((d) => d.status === "processing");
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setInterval(() => void load().then(onDocsChanged), 1500);
    return () => clearInterval(t);
  }, [anyProcessing, load, onDocsChanged]);

  async function upload(files: FileList | File[], replaces?: string) {
    setError(null);
    for (const file of Array.from(files)) {
      const form = new FormData();
      form.append("file", file);
      if (replaces) form.append("replaces", replaces);
      try {
        await api("/documents", { method: "POST", body: form });
      } catch (e) {
        setError(`${file.name}: ${(e as Error).message}`);
      }
    }
    await load();
    onDocsChanged();
  }

  async function remove(d: DocumentDto) {
    const msg = d.status === "failed"
      ? `Remove "${d.name}"?`
      : `Delete "${d.name}" permanently?\n\nThis also deletes every chat answer that was based on it. This cannot be undone.`;
    if (!confirm(msg)) return;
    try {
      await api(`/documents/${d.id}`, { method: "DELETE" });
      onSelectedChange(selected.filter((id) => id !== d.id));
      await load();
      onDocsChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <section aria-label="Documents">
      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); void upload(e.dataTransfer.files); }}
        className={`rounded-lg border-2 border-dashed p-4 text-center text-sm ${dragging ? "border-stone-900 bg-stone-100" : "border-stone-300"}`}
      >
        <button onClick={() => fileInput.current?.click()} className="font-medium underline">Upload documents</button>
        <p className="mt-1 text-xs text-stone-500">PDF, DOCX, TXT or Markdown, up to 25 MB. Drop files here.</p>
        <input ref={fileInput} type="file" multiple hidden accept=".pdf,.docx,.txt,.md,.markdown"
          onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ""; }} />
        <input ref={replaceInput} type="file" hidden accept=".pdf,.docx,.txt,.md,.markdown"
          onChange={(e) => {
            if (e.target.files?.[0] && replaceTarget.current) void upload([e.target.files[0]], replaceTarget.current);
            e.target.value = "";
          }} />
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}

      <ul className="mt-4 space-y-2">
        {docs.length === 0 && <li className="text-sm text-stone-500">No documents yet.</li>}
        {docs.map((d) => (
          <li key={d.id} className="rounded-md border border-stone-200 bg-white p-2 text-sm">
            <div className="flex items-start gap-2">
              {d.status === "ready" && (
                <input
                  type="checkbox" className="mt-1" aria-label={`Only search in ${d.name}`}
                  checked={selected.includes(d.id)}
                  onChange={(e) => onSelectedChange(e.target.checked ? [...selected, d.id] : selected.filter((x) => x !== d.id))}
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={d.name}>{d.name}</p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-stone-500">
                  <span className={`rounded px-1.5 py-0.5 ${STATUS_STYLE[d.status]}`}>
                    {d.status === "processing" ? "Processing…" : d.status === "ready" ? "Ready" : "Failed"}
                  </span>
                  {d.status === "ready" && <span>v{d.version}</span>}
                  {d.status === "ready" && d.page_count && <span>{d.page_count} pages</span>}
                </p>
                {d.error && <p className="mt-1 text-xs text-red-700">{d.error}</p>}
              </div>
            </div>
            <div className="mt-2 flex gap-3 text-xs">
              {d.status === "ready" && (
                <button className="underline" onClick={() => { replaceTarget.current = d.id; replaceInput.current?.click(); }}>
                  Upload new version
                </button>
              )}
              <button className="text-red-700 underline" onClick={() => void remove(d)}>
                {d.status === "failed" ? "Dismiss" : "Delete"}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {selected.length > 0 && (
        <p className="mt-3 text-xs text-stone-600">
          Searching only {selected.length} selected document{selected.length > 1 ? "s" : ""}.{" "}
          <button className="underline" onClick={() => onSelectedChange([])}>Search all</button>
        </p>
      )}
    </section>
  );
}
