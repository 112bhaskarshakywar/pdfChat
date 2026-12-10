export type Block =
  | { type: "heading"; text: string; level: number; page: number | null }
  | { type: "paragraph"; text: string; page: number | null }
  | { type: "table"; rows: string[][]; page: number | null; pageEnd: number | null };

export interface Extracted {
  blocks: Block[];
  pageCount: number | null;
}

export interface Chunk {
  ord: number;
  kind: "text" | "table";
  section: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
}

/** Error whose message is safe to show to the end user. */
export class IngestError extends Error {}
