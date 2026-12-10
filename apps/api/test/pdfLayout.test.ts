import { describe, expect, it } from "vitest";
import { layoutToBlocks, type PageInput, type TextItem } from "../src/ingest/pdfLayout.js";

const t = (str: string, x: number, y: number, h = 10): TextItem => ({ str, x, y, w: str.length * h * 0.5, h });

describe("layoutToBlocks", () => {
  it("rebuilds a table from positioned cells, including an empty cell", () => {
    const items: TextItem[] = [
      t("Item", 50, 700), t("Qty", 250, 700), t("Price", 400, 700),
      t("Widget", 50, 686), t("4", 250, 686), t("12.50", 400, 686),
      t("Gadget", 50, 672), /* qty empty */ t("99.00", 400, 672),
    ];
    const { blocks } = layoutToBlocks([{ page: 1, height: 800, items }]);
    expect(blocks).toHaveLength(1);
    const table = blocks[0]!;
    expect(table.type).toBe("table");
    if (table.type !== "table") return;
    expect(table.rows).toEqual([["Item", "Qty", "Price"], ["Widget", "4", "12.50"], ["Gadget", "", "99.00"]]);
  });

  it("keeps prose as paragraphs and detects headings by size", () => {
    const items: TextItem[] = [
      t("Termination", 50, 700, 18),
      t("Either party may end this agreement", 50, 670), t("with thirty days notice.", 50, 658),
      t("Fees are due monthly.", 50, 620),
    ];
    const { blocks } = layoutToBlocks([{ page: 1, height: 800, items }]);
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "paragraph"]);
    expect((blocks[1] as { text: string }).text).toBe("Either party may end this agreement with thirty days notice.");
  });

  it("merges a table split across pages and drops repeated headers/footers", () => {
    const page = (n: number, rows: [string, string][], withHeader: boolean): PageInput => ({
      page: n,
      height: 800,
      items: [
        t("ACME Confidential", 50, 780), // running header
        t(`Page ${n}`, 280, 20), // running footer
        ...(withHeader ? [t("Name", 50, 700), t("Amount", 300, 700)] : []),
        ...rows.flatMap(([a, b], i) => [t(a, 50, 686 - i * 14), t(b, 300, 686 - i * 14)]),
      ],
    });
    const { blocks } = layoutToBlocks([
      page(1, [["Alpha", "1"], ["Beta", "2"]], true),
      page(2, [["Gamma", "3"], ["Delta", "4"]], false),
      page(3, [["Eps", "5"], ["Zeta", "6"]], false),
    ]);
    const tables = blocks.filter((b) => b.type === "table");
    expect(tables).toHaveLength(1);
    const rows = (tables[0] as { rows: string[][] }).rows;
    expect(rows.length).toBe(7);
    expect(JSON.stringify(blocks)).not.toContain("ACME Confidential");
  });
});
