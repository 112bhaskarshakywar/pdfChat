import { describe, expect, it } from "vitest";
import { chunkBlocks, splitLong } from "../src/ingest/chunker.js";
import { extractText } from "../src/ingest/extract.js";
import type { Block } from "../src/ingest/types.js";

describe("chunkBlocks", () => {
  it("tracks the heading path and pages", () => {
    const blocks: Block[] = [
      { type: "heading", text: "Termination", level: 1, page: 2 },
      { type: "heading", text: "Notice", level: 2, page: 2 },
      { type: "paragraph", text: "Either party may terminate with 30 days written notice.", page: 2 },
    ];
    const chunks = chunkBlocks(blocks);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ section: "Termination > Notice", pageStart: 2, pageEnd: 2, kind: "text" });
  });

  it("never exceeds the max size and keeps every word", () => {
    const para = Array.from({ length: 400 }, (_, i) => `word${i}.`).join(" ");
    const chunks = chunkBlocks([{ type: "paragraph", text: para, page: 1 }]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(1500);
    const all = chunks.map((c) => c.content).join(" ");
    for (let i = 0; i < 400; i++) expect(all).toContain(`word${i}.`);
  });

  it("repeats the table header in every table chunk", () => {
    const rows = [["Item", "Qty", "Price"], ...Array.from({ length: 120 }, (_, i) => [`Product number ${i}`, String(i), `${i * 10}.00`])];
    const chunks = chunkBlocks([{ type: "table", rows, page: 4, pageEnd: 5 }]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.kind).toBe("table");
      expect(c.content.startsWith("| Item | Qty | Price |")).toBe(true);
      expect(c.pageStart).toBe(4);
      expect(c.pageEnd).toBe(5);
    }
    const all = chunks.map((c) => c.content).join("\n");
    expect(all).toContain("Product number 119");
  });

  it("splitLong handles text without any spaces", () => {
    const parts = splitLong("x".repeat(5000), 1000);
    expect(parts.every((p) => p.length <= 1000)).toBe(true);
    expect(parts.join("").length).toBe(5000);
  });
});

describe("extractText", () => {
  it("parses markdown headings, tables and paragraphs", () => {
    const md = "# Pricing\n\nOur plans:\n\n| Plan | Price |\n|---|---|\n| Pro | $49 |\n| Team | $99 |\n\nAll prices exclude tax.";
    const { blocks } = extractText(md, true);
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "table", "paragraph"]);
    const table = blocks[2] as Extract<Block, { type: "table" }>;
    expect(table.rows).toEqual([["Plan", "Price"], ["Pro", "$49"], ["Team", "$99"]]);
  });
  it("rejects empty files", () => {
    expect(() => extractText("   \n\n", false)).toThrow();
  });
});
