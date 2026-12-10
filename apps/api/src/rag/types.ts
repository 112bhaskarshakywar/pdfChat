export interface RetrievedChunk {
  id: string;
  documentId: string;
  docName: string;
  docVersion: number;
  ord: number;
  kind: "text" | "table";
  section: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  similarity: number | null; // cosine similarity if found by vector search
  score: number; // fused rank score
}

export interface Citation {
  n: number;
  chunkId: string;
  documentId: string;
  docName: string;
  docVersion: number;
  section: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  /** Exact span copied from the source text (not the model's rendition). */
  quote: string;
  /** Full chunk text so the UI can show context around the quote, even after the source is replaced. */
  chunkText: string;
  quoteStart: number;
  quoteEnd: number;
}

export interface Claim {
  text: string;
  citations: number[]; // Citation.n
  /** e.g. numbers in the claim that do not appear in its quoted evidence */
  flags: string[];
}

export interface AnswerPayload {
  status: "answered" | "not_found";
  claims: Claim[];
  citations: Citation[];
  caveat?: string;
  /** Number of model statements removed because their evidence could not be verified. */
  droppedClaims: number;
  reason?: "no_documents" | "low_relevance" | "model_declined" | "unverified";
}

export interface RawClaim {
  text: string;
  citations: { source: number; quote: string }[];
}
