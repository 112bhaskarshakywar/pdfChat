/**
 * Pure layout analysis: turns positioned text fragments into lines, table rows, paragraphs
 * and headings. Kept free of pdfjs so it can be unit tested with plain data.
 */
import type { Block } from "./types.js";

export interface TextItem {
  str: string;
  x: number;
  y: number; // baseline, PDF coordinates (origin bottom-left)
  w: number;
  h: number; // font height
}

export interface Cell {
  x0: number;
  x1: number;
  text: string;
}

export interface Line {
  y: number;
  h: number;
  cells: Cell[];
}

export interface PageInput {
  page: number;
  height: number;
  items: TextItem[];
}

const COLUMN_GAP_FACTOR = 0.9; // gap wider than 0.9 x font height starts a new cell
const SAME_LINE_FACTOR = 0.5;

export function buildLines(items: TextItem[]): Line[] {
  const real = items.filter((i) => i.str.trim() !== "" && Number.isFinite(i.x) && Number.isFinite(i.y));
  real.sort((a, b) => b.y - a.y || a.x - b.x);

  const rows: TextItem[][] = [];
  for (const it of real) {
    const row = rows[rows.length - 1];
    const h = Math.max(it.h, 1);
    if (row && Math.abs(row[0]!.y - it.y) <= h * SAME_LINE_FACTOR) row.push(it);
    else rows.push([it]);
  }

  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    const h = Math.max(...row.map((i) => i.h), 1);
    const cells: Cell[] = [];
    for (const it of row) {
      const last = cells[cells.length - 1];
      const gap = last ? it.x - last.x1 : 0;
      if (last && gap <= h * COLUMN_GAP_FACTOR) {
        const needSpace = gap > h * 0.12 && !last.text.endsWith(" ") && !it.str.startsWith(" ");
        last.text += (needSpace ? " " : "") + it.str;
        last.x1 = Math.max(last.x1, it.x + it.w);
      } else {
        cells.push({ x0: it.x, x1: it.x + it.w, text: it.str });
      }
    }
    for (const c of cells) c.text = c.text.replace(/\s+/g, " ").trim();
    return { y: row[0]!.y, h, cells: cells.filter((c) => c.text !== "") };
  }).filter((l) => l.cells.length > 0);
}

const norm = (s: string) => s.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
const lineText = (l: Line) => l.cells.map((c) => c.text).join(" ");

/** Drop repeating headers/footers/page numbers (same text, top or bottom of >=50% of pages). */
export function stripRunningHeadersFooters(pages: { page: number; height: number; lines: Line[] }[]): void {
  if (pages.length < 3) return;
  const counts = new Map<string, number>();
  const edge = (p: { height: number }, l: Line) => l.y > p.height * 0.92 || l.y < p.height * 0.08;
  for (const p of pages) {
    const seen = new Set<string>();
    for (const l of p.lines) if (edge(p, l)) seen.add(norm(lineText(l)));
    for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
  for (const p of pages) {
    p.lines = p.lines.filter((l) => !(edge(p, l) && (counts.get(norm(lineText(l))) ?? 0) >= threshold));
  }
}

function median(nums: number[]): number {
  if (nums.length === 0) return 10;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Assign a line's cells to header columns by horizontal overlap (handles empty cells). */
function alignRow(line: Line, header: Cell[]): string[] {
  const row: string[] = header.map(() => "");
  for (const c of line.cells) {
    let best = 0;
    let bestScore = -Infinity;
    header.forEach((hc, i) => {
      const overlap = Math.min(c.x1, hc.x1) - Math.max(c.x0, hc.x0);
      const dist = Math.abs((c.x0 + c.x1) / 2 - (hc.x0 + hc.x1) / 2);
      const score = overlap > 0 ? 1000 + overlap : -dist;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    });
    row[best] = row[best] ? `${row[best]} ${c.text}` : c.text;
  }
  return row;
}

const BULLET = /^(•|●|▪|[-*–]|\(?\d{1,3}[.)]|\(?[a-z][.)])\s+/i;

export function pageBlocks(lines: Line[], page: number, bodyHeight: number): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let prev: Line | undefined;

  const flushPara = () => {
    if (para.length) {
      let text = "";
      for (const part of para) {
        if (!text) text = part;
        else if (/[A-Za-z]-$/.test(text) && /^[a-z]/.test(part)) text = text.slice(0, -1) + part; // de-hyphenate
        else text += " " + part;
      }
      blocks.push({ type: "paragraph", text: text.trim(), page });
      para = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.cells.length >= 2) {
      // Collect a run of multi-cell lines => table candidate
      let j = i;
      while (j < lines.length && lines[j]!.cells.length >= 2) j++;
      const run = lines.slice(i, j);
      if (run.length >= 2) {
        flushPara();
        const header = run[0]!.cells;
        const rows = [header.map((c) => c.text), ...run.slice(1).map((l) => alignRow(l, header))];
        blocks.push({ type: "table", rows, page, pageEnd: page });
        prev = run[run.length - 1];
        i = j;
        continue;
      }
    }

    const text = lineText(line);
    const isHeading = line.cells.length === 1 && line.h >= bodyHeight * 1.2 && text.length <= 120;
    if (isHeading) {
      flushPara();
      const level = line.h >= bodyHeight * 1.8 ? 1 : line.h >= bodyHeight * 1.4 ? 2 : 3;
      blocks.push({ type: "heading", text, level, page });
    } else {
      const bigGap = prev ? (prev.y - line.y) > Math.max(prev.h, line.h) * 1.7 : false;
      if (bigGap || BULLET.test(text)) flushPara();
      para.push(text);
    }
    prev = line;
    i++;
  }
  flushPara();
  return blocks;
}

/** Merge a table that continues across a page break into the previous table. */
export function mergeCrossPageTables(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (
      b.type === "table" && last?.type === "table" &&
      b.page !== null && last.pageEnd !== null && b.page === last.pageEnd + 1 &&
      b.rows[0]?.length === last.rows[0]?.length
    ) {
      const repeatedHeader = b.rows[0]!.join("|").toLowerCase() === last.rows[0]!.join("|").toLowerCase();
      last.rows.push(...(repeatedHeader ? b.rows.slice(1) : b.rows));
      last.pageEnd = b.pageEnd ?? b.page;
    } else out.push(b);
  }
  return out;
}

export function layoutToBlocks(pages: PageInput[]): { blocks: Block[]; chars: number } {
  const laid = pages.map((p) => ({ page: p.page, height: p.height, lines: buildLines(p.items) }));
  stripRunningHeadersFooters(laid);
  const bodyHeight = median(laid.flatMap((p) => p.lines.map((l) => l.h)));
  const blocks = mergeCrossPageTables(laid.flatMap((p) => pageBlocks(p.lines, p.page, bodyHeight)));
  const chars = laid.reduce((n, p) => n + p.lines.reduce((m, l) => m + lineText(l).length, 0), 0);
  return { blocks, chars };
}
