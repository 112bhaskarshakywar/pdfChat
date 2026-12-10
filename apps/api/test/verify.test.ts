import { describe, expect, it } from "vitest";
import type { RetrievedChunk } from "../src/rag/types.js";
import { findQuoteSpan, normalize, numbersIn, payloadToText, verifyClaims } from "../src/rag/verify.js";

const chunk = (id: string, content: string, extra: Partial<RetrievedChunk> = {}): RetrievedChunk => ({
  id, documentId: "doc-" + id, docName: "Contract.pdf", docVersion: 2, ord: 0, kind: "text", section: "Payment",
  pageStart: 3, pageEnd: 3, content, similarity: 0.5, score: 1, ...extra,
});

describe("normalize / findQuoteSpan", () => {
  it("ignores punctuation, case and markup but not wording", () => {
    expect(normalize("| Late FEE | 5% |")).toBe("late fee 5");
    const src = "Payment is due within thirty (30) days of invoice.";
    const span = findQuoteSpan(src, "payment is due within thirty 30 days")!;
    expect(src.slice(span.start, span.end)).toBe("Payment is due within thirty (30) days");
    expect(findQuoteSpan(src, "payment is due within sixty days")).toBeNull();
  });
  it("rejects trivially short quotes", () => {
    expect(findQuoteSpan("The fee is 5%.", "5%")).toBeNull();
  });
  it("works with non-latin scripts", () => {
    const src = "भुगतान 30 दिनों के भीतर देय है।";
    expect(findQuoteSpan(src, "भुगतान 30 दिनों के भीतर")).not.toBeNull();
  });
});

describe("numbersIn", () => {
  it("normalises separators", () => {
    expect(numbersIn("Rs 1,00,000 and 2,500.50 and 007")).toEqual(["100000", "2500.50", "7"]);
  });
});

describe("verifyClaims", () => {
  const sources = new Map([
    [1, chunk("a", "The late payment fee is 5% per month on any overdue balance.")],
    [2, chunk("b", "| Plan | Price |\n| --- | --- |\n| Pro | 49 USD per month |", { kind: "table", docName: "Prices.pdf" })],
  ]);

  it("keeps claims whose quotes exist and drops fabricated ones", () => {
    const r = verifyClaims(
      [
        { text: "Late fees are 5% per month.", citations: [{ source: 1, quote: "late payment fee is 5% per month" }] },
        { text: "There is a 10% discount for early payment.", citations: [{ source: 1, quote: "10% discount for early payment applies" }] },
        { text: "No citations at all.", citations: [] },
      ],
      sources,
    );
    expect(r.claims).toHaveLength(1);
    expect(r.dropped).toBe(2);
    expect(r.citations).toHaveLength(1);
    expect(r.citations[0]!.quote).toBe("late payment fee is 5% per month");
  });

  it("drops citations to unknown source numbers", () => {
    const r = verifyClaims([{ text: "x", citations: [{ source: 99, quote: "late payment fee is 5% per month" }] }], sources);
    expect(r.claims).toHaveLength(0);
  });

  it("flags figures that are not in the quoted evidence (wrong number)", () => {
    const r = verifyClaims(
      [{ text: "Late fee is 15% per month.", citations: [{ source: 1, quote: "late payment fee is 5% per month" }] }],
      sources,
    );
    expect(r.claims[0]!.flags[0]).toMatch(/15/);
  });

  it("verifies table rows even though the model drops the pipes", () => {
    const r = verifyClaims([{ text: "Pro costs 49 USD per month.", citations: [{ source: 2, quote: "Pro 49 USD per month" }] }], sources);
    expect(r.claims).toHaveLength(1);
    expect(r.claims[0]!.flags).toHaveLength(0);
    expect(r.citations[0]!.docName).toBe("Prices.pdf");
  });

  it("renumbers citations densely and shares identical evidence", () => {
    const r = verifyClaims(
      [
        { text: "bad", citations: [{ source: 2, quote: "this text is not in the table at all" }] },
        { text: "Fee A", citations: [{ source: 1, quote: "late payment fee is 5% per month" }] },
        { text: "Fee B", citations: [{ source: 1, quote: "late payment fee is 5% per month" }] },
      ],
      sources,
    );
    expect(r.citations.map((c) => c.n)).toEqual([1]);
    expect(r.claims.map((c) => c.citations)).toEqual([[1], [1]]);
  });

  it("renders text with citation markers", () => {
    const r = verifyClaims([{ text: "Fee A", citations: [{ source: 1, quote: "late payment fee is 5% per month" }] }], sources);
    const text = payloadToText({ status: "answered", claims: r.claims, citations: r.citations, droppedClaims: 0 });
    expect(text).toBe("Fee A [1]");
  });
});
