/**
 * Citation verification. The model is NOT trusted: every claim must carry a quote that actually
 * exists in the retrieved text. Claims without verifiable evidence are removed, so the user sees
 * either a sourced answer or an honest "not found", never an unsupported statement.
 */
import type { AnswerPayload, Citation, Claim, RawClaim, RetrievedChunk } from "./types.js";

const KEEP = /[\p{L}\p{N}\p{M}]/u;
export const MIN_QUOTE_CHARS = 10; // normalized length; stops "5%"-style quotes proving nothing

/** Lowercase, drop punctuation/markup, collapse whitespace; keep a map back to original offsets. */
export function normalizeWithMap(s: string): { text: string; map: number[] } {
  let text = "";
  const map: number[] = [];
  let lastSpace = true;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (KEEP.test(ch)) {
      for (const lc of ch.toLowerCase()) {
        text += lc;
        map.push(i);
      }
      lastSpace = false;
    } else if (!lastSpace) {
      text += " ";
      map.push(i);
      lastSpace = true;
    }
    i += ch.length;
  }
  if (text.endsWith(" ")) {
    text = text.slice(0, -1);
    map.pop();
  }
  return { text, map };
}

export const normalize = (s: string) => normalizeWithMap(s).text;

/** Locate `quote` inside `source`, tolerant to punctuation/markdown/whitespace but not to wording. */
export function findQuoteSpan(source: string, quote: string): { start: number; end: number } | null {
  const q = normalize(quote);
  if (q.length < MIN_QUOTE_CHARS) return null;
  const n = normalizeWithMap(source);
  const idx = n.text.indexOf(q);
  if (idx === -1) return null;
  const start = n.map[idx]!;
  const lastOrig = n.map[idx + q.length - 1]!;
  const lastCp = source.codePointAt(lastOrig)!;
  return { start, end: lastOrig + String.fromCodePoint(lastCp).length };
}

/** Numeric tokens, normalized so "1,00,000" == "100000" and "5.0%" -> "5.0". */
export function numbersIn(s: string): string[] {
  const noGroups = s.replace(/(?<=\d),(?=\d{2,3}(?!\d))/g, "");
  return (noGroups.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => n.replace(/^0+(?=\d)/, ""));
}

export function verifyClaims(
  raw: RawClaim[],
  sources: Map<number, RetrievedChunk>,
): { claims: Claim[]; citations: Citation[]; dropped: number } {
  const citations: Citation[] = [];
  const keyToN = new Map<string, number>();
  const claims: Claim[] = [];
  let dropped = 0;

  for (const rc of raw) {
    const nums: number[] = [];
    const evidence: string[] = [];
    for (const c of rc.citations) {
      const chunk = sources.get(c.source);
      if (!chunk) continue;
      const span = findQuoteSpan(chunk.content, c.quote);
      if (!span) continue;
      const key = `${chunk.id}:${span.start}:${span.end}`;
      let n = keyToN.get(key);
      if (n === undefined) {
        n = citations.length + 1;
        keyToN.set(key, n);
        citations.push({
          n,
          chunkId: chunk.id,
          documentId: chunk.documentId,
          docName: chunk.docName,
          docVersion: chunk.docVersion,
          section: chunk.section,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          quote: chunk.content.slice(span.start, span.end),
          chunkText: chunk.content,
          quoteStart: span.start,
          quoteEnd: span.end,
        });
      }
      if (!nums.includes(n)) nums.push(n);
      evidence.push(chunk.content.slice(span.start, span.end));
    }

    if (nums.length === 0 || rc.text.trim() === "") {
      dropped++;
      continue;
    }

    const flags: string[] = [];
    const evidenceNums = new Set(numbersIn(evidence.join(" ")));
    const missing = [...new Set(numbersIn(rc.text))].filter((x) => !evidenceNums.has(x));
    if (missing.length) flags.push(`Figures not found verbatim in the quoted text: ${missing.join(", ")}`);

    claims.push({ text: rc.text.trim(), citations: nums, flags });
  }

  // Drop citations that no surviving claim references and renumber densely.
  const used = new Set(claims.flatMap((c) => c.citations));
  const remap = new Map<number, number>();
  const finalCitations = citations
    .filter((c) => used.has(c.n))
    .map((c, i) => {
      remap.set(c.n, i + 1);
      return { ...c, n: i + 1 };
    });
  for (const c of claims) c.citations = c.citations.map((n) => remap.get(n)!);

  return { claims, citations: finalCitations, dropped };
}

export function payloadToText(p: AnswerPayload): string {
  if (p.status === "not_found") return p.caveat ?? "I couldn't find a reliable answer in your documents.";
  const body = p.claims.map((c) => `${c.text} ${c.citations.map((n) => `[${n}]`).join("")}`).join("\n");
  return p.caveat ? `${body}\n\n${p.caveat}` : body;
}
