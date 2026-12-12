import type { Block, Chunk } from "./types.js";

export interface ChunkOptions {
  /** Soft target size for text chunks (chars). */
  target: number;
  /** Hard cap for one chunk (chars). */
  max: number;
  /** Chunks of text shorter than this get merged forward when possible. */
  min: number;
  /** Chars of the previous chunk repeated at the start of the next (context bridge). */
  overlap: number;
}

// export const DEFAULT_CHU/NK_OPTIONS: ChunkOptions = { target: 900, max: 1500, min: 200, overlap: 150 };
export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { target: 600, max: 1000, min: 150, overlap: 100 };
type Para = { text: string; page: number | null };

/** Split an oversized paragraph on sentence boundaries, falling back to word boundaries. */
export function splitLong(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  const sentences = text.split(/(?<=[.!?;:।])\s+/);
  let cur = "";
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (const s of sentences) {
    if (s.length > max) {
      push();
      let rest = s;
      while (rest.length > max) {
        let cut = rest.lastIndexOf(" ", max);
        if (cut < max * 0.5) cut = max;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      cur = rest;
    } else if (cur.length + s.length + 1 > max) {
      push();
      cur = s;
    } else {
      cur = cur ? `${cur} ${s}` : s;
    }
  }
  push();
  return out;
}

const mdRow = (cells: string[]) => `| ${cells.map((c) => c.replace(/\|/g, "/")).join(" | ")} |`;

/** Tail of a chunk reused as the start of the next one, cut at a word boundary. */
function overlapTail(text: string, overlap: number): string {
  if (overlap <= 0 || text.length <= overlap) return "";
  const slice = text.slice(text.length - overlap);
  const sp = slice.indexOf(" ");
  return sp === -1 ? slice : slice.slice(sp + 1);
}

export function chunkBlocks(blocks: Block[], opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS): Chunk[] {
  const chunks: Chunk[] = [];
  const headingStack: { level: number; text: string }[] = [];
  const section = () => (headingStack.length ? headingStack.map((h) => h.text).join(" > ").slice(0, 240) : null);

  let buf: Para[] = [];
  let bufLen = 0;
  let carry = ""; // overlap text to prepend to the next text chunk

  const emit = (kind: "text" | "table", content: string, pageStart: number | null, pageEnd: number | null) => {
    chunks.push({ ord: chunks.length, kind, section: section(), pageStart, pageEnd, content });
  };

  const flushText = (viaSize: boolean) => {
    if (buf.length === 0) return;
    const body = buf.map((p) => p.text).join("\n");
    const pages = buf.map((p) => p.page).filter((p): p is number => p !== null);
    const content = carry ? `${carry}\n${body}` : body;
    emit("text", content, pages.length ? Math.min(...pages) : null, pages.length ? Math.max(...pages) : null);
    carry = viaSize ? overlapTail(body, opts.overlap) : "";
    buf = [];
    bufLen = 0;
  };

  const addParagraph = (p: Para) => {
    for (const piece of splitLong(p.text, opts.max - opts.overlap - 10)) {
      if (bufLen + piece.length > opts.target && bufLen >= opts.min) flushText(true);
      buf.push({ text: piece, page: p.page });
      bufLen += piece.length + 1;
    }
  };

  const addTable = (rows: string[][], pageStart: number | null, pageEnd: number | null) => {
    if (rows.length === 0) return;
    flushText(false);
    const header = rows[0]!;
    const headLines = rows.length > 1 ? [mdRow(header), mdRow(header.map(() => "---"))] : [];
    const bodyRows = rows.length > 1 ? rows.slice(1) : rows;
    const headLen = headLines.join("\n").length;

    let cur: string[] = [];
    let curLen = headLen;
    const flush = () => {
      if (cur.length) emit("table", [...headLines, ...cur].join("\n"), pageStart, pageEnd);
      cur = [];
      curLen = headLen;
    };
    for (const r of bodyRows) {
      const line = mdRow(r);
      // A single row bigger than the cap is split by words (rare: huge merged cells).
      const parts = line.length + headLen > opts.max ? splitLong(line, Math.max(200, opts.max - headLen)) : [line];
      for (const part of parts) {
        if (curLen + part.length + 1 > opts.max && cur.length) flush();
        cur.push(part);
        curLen += part.length + 1;
      }
    }
    flush();
    carry = "";
  };

  for (const b of blocks) {
    if (b.type === "heading") {
      flushText(false);
      while (headingStack.length && headingStack[headingStack.length - 1]!.level >= b.level) headingStack.pop();
      headingStack.push({ level: b.level, text: b.text.slice(0, 120) });
    } else if (b.type === "paragraph") {
      addParagraph({ text: b.text, page: b.page });
    } else {
      addTable(b.rows, b.page, b.pageEnd ?? b.page);
    }
  }
  flushText(false);

  return chunks.filter((c) => c.content.trim().length > 0);
}
