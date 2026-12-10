import mammoth from "mammoth";
import { parse as parseHtml, type HTMLElement } from "node-html-parser";
import { config } from "../config.js";
import { layoutToBlocks, type PageInput, type TextItem } from "./pdfLayout.js";
import { IngestError, type Block, type Extracted } from "./types.js";

export type FileKind = "pdf" | "docx" | "txt" | "md";

/** Decide the type from extension AND verify magic bytes, so a renamed file can't reach the wrong parser. */
export function detectKind(filename: string, buf: Buffer): FileKind {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf") {
    if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new IngestError("This file is not a valid PDF.");
    return "pdf";
  }
  if (ext === "docx") {
    if (buf.readUInt32BE(0) !== 0x504b0304) throw new IngestError("This file is not a valid .docx document.");
    return "docx";
  }
  if (ext === "txt" || ext === "md" || ext === "markdown") {
    if (buf.includes(0)) throw new IngestError("This file does not look like plain text.");
    return ext === "txt" ? "txt" : "md";
  }
  if (ext === "doc") throw new IngestError("Old .doc files are not supported. Please save as .docx or PDF.");
  throw new IngestError("Unsupported file type. Upload PDF, DOCX, TXT or Markdown.");
}

export async function extract(kind: FileKind, buf: Buffer): Promise<Extracted> {
  switch (kind) {
    case "pdf":
      return extractPdf(buf);
    case "docx":
      return extractDocx(buf);
    default:
      return extractText(buf.toString("utf8"), kind === "md");
  }
}

// ---------------------------------------------------------------- PDF
async function extractPdf(buf: Buffer): Promise<Extracted> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    await task.destroy().catch(() => undefined);
    const name = (e as Error).name;
    if (name === "PasswordException") throw new IngestError("This PDF is password protected. Remove the password and upload again.");
    throw new IngestError("Could not read this PDF. It may be corrupted.");
  }

  try {
    if (doc.numPages > config.MAX_PAGES_PER_DOC) {
      throw new IngestError(`This PDF has ${doc.numPages} pages; the limit is ${config.MAX_PAGES_PER_DOC}.`);
    }
    const pages: PageInput[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const [, , , top] = page.view as number[];
      const content = await page.getTextContent();
      const items: TextItem[] = [];
      for (const it of content.items) {
        if (!("str" in it)) continue;
        const t = it.transform as number[];
        items.push({ str: it.str, x: t[4]!, y: t[5]!, w: it.width, h: it.height || Math.abs(t[3]!) || 10 });
      }
      pages.push({ page: p, height: top ?? 842, items });
      page.cleanup();
    }
    const { blocks, chars } = layoutToBlocks(pages);
    // A PDF with (almost) no text layer is a scan: we do not OCR in v1 and must not pretend to have read it.
    if (chars < 40 * Math.min(doc.numPages, 5)) {
      throw new IngestError(
        "This PDF has no readable text (it looks like a scan). OCR is not supported yet; upload a text-based PDF.",
      );
    }
    return { blocks, pageCount: doc.numPages };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

// ---------------------------------------------------------------- DOCX
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

function htmlToBlocks(root: HTMLElement): Block[] {
  const blocks: Block[] = [];
  const walk = (el: HTMLElement) => {
    for (const node of el.childNodes) {
      const n = node as HTMLElement;
      const tag = n.tagName?.toLowerCase();
      if (!tag) continue;
      if (/^h[1-6]$/.test(tag)) {
        const text = clean(n.text);
        if (text) blocks.push({ type: "heading", text, level: Number(tag[1]), page: null });
      } else if (tag === "p") {
        const text = clean(n.text);
        if (text) blocks.push({ type: "paragraph", text, page: null });
      } else if (tag === "ul" || tag === "ol") {
        for (const li of n.querySelectorAll("li")) {
          const text = clean(li.text);
          if (text) blocks.push({ type: "paragraph", text: `• ${text}`, page: null });
        }
      } else if (tag === "table") {
        const rows = n
          .querySelectorAll("tr")
          .map((tr) => tr.querySelectorAll("th, td").map((td) => clean(td.text)))
          .filter((r) => r.some((c) => c !== ""));
        if (rows.length) blocks.push({ type: "table", rows: normalizeRows(rows), page: null, pageEnd: null });
      } else {
        walk(n);
      }
    }
  };
  walk(root);
  return blocks;
}

function normalizeRows(rows: string[][]): string[][] {
  const width = Math.max(...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...Array(width - r.length).fill("")]);
}

async function extractDocx(buf: Buffer): Promise<Extracted> {
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: buf })).value;
  } catch {
    throw new IngestError("Could not read this .docx file. It may be corrupted.");
  }
  const blocks = htmlToBlocks(parseHtml(html));
  if (blocks.length === 0) throw new IngestError("No text was found in this document.");
  return { blocks, pageCount: null }; // .docx has no fixed pages; citations show the section instead
}

// ---------------------------------------------------------------- TXT / MD
export function extractText(text: string, markdown: boolean): Extracted {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let table: string[][] = [];

  const flushPara = () => {
    if (para.length) blocks.push({ type: "paragraph", text: clean(para.join(" ")), page: null });
    para = [];
  };
  const flushTable = () => {
    if (table.length) blocks.push({ type: "table", rows: normalizeRows(table), page: null, pageEnd: null });
    table = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (markdown && /^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) table.push(cells); // skip |---|---| separator
      continue;
    }
    flushTable();
    const h = markdown ? /^(#{1,6})\s+(.*)$/.exec(line) : null;
    if (h) {
      flushPara();
      blocks.push({ type: "heading", text: clean(h[2]!), level: h[1]!.length, page: null });
    } else if (line.trim() === "") {
      flushPara();
    } else if (/^\s*([-*•]|\d{1,3}[.)])\s+/.test(line)) {
      flushPara();
      para.push(line.trim());
    } else {
      para.push(line.trim());
    }
  }
  flushPara();
  flushTable();
  if (blocks.length === 0) throw new IngestError("This file is empty.");
  return { blocks, pageCount: null };
}
