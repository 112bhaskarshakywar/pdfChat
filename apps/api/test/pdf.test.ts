import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chunkBlocks } from "../src/ingest/chunker.js";
import { detectKind, extract } from "../src/ingest/extract.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pdf = readFileSync(path.join(here, "fixtures", "service-agreement.pdf"));

describe("real PDF extraction", () => {
  it("extracts headings, a table that continues across pages, and strips running footers", async () => {
    const { blocks, pageCount } = await extract(detectKind("service-agreement.pdf", pdf), pdf);
    expect(pageCount).toBe(3);

    const headings = blocks.filter((b) => b.type === "heading").map((b) => (b as { text: string }).text);
    expect(headings).toEqual(expect.arrayContaining(["1. Payment Terms", "2. Fee Schedule", "3. Termination"]));

    const tables = blocks.filter((b) => b.type === "table");
    expect(tables).toHaveLength(1); // page-1 part and page-2 continuation merged
    const t = tables[0] as { rows: string[][]; page: number; pageEnd: number };
    expect(t.rows[0]).toEqual(["Service", "Unit", "Monthly Fee (USD)"]);
    expect(t.rows).toContainEqual(["Premium Support", "per seat", "60.00"]);
    expect(t.rows).toContainEqual(["Data Migration", "per GB", "2.00"]);
    expect([t.page, t.pageEnd]).toEqual([1, 2]);

    expect(JSON.stringify(blocks)).not.toContain("Northwind Confidential");
  });

  it("produces chunks that keep table rows with their header and carry page numbers", async () => {
    const { blocks } = await extract("pdf", pdf);
    const chunks = chunkBlocks(blocks);
    const table = chunks.find((c) => c.kind === "table")!;
    expect(table.content).toContain("| Service | Unit | Monthly Fee (USD) |");
    expect(table.content).toContain("| Premium Support | per seat | 60.00 |");
    expect(table.section).toBe("Service Agreement > 2. Fee Schedule"); // title is the parent heading
    expect([table.pageStart, table.pageEnd]).toEqual([1, 2]);
    const term = chunks.find((c) => c.content.includes("ninety (90) days"))!;
    expect(term.section).toBe("Service Agreement > 3. Termination");
    expect(term.pageStart).toBe(2);
  });

  it("rejects files whose bytes do not match the extension", () => {
    expect(() => detectKind("fake.pdf", Buffer.from("not a pdf"))).toThrow(/valid PDF/);
    expect(() => detectKind("x.exe", Buffer.from("MZ"))).toThrow(/Unsupported/);
  });
});
