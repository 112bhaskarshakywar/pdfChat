export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const res = await fetch(`/api${path}`, {
    credentials: "same-origin",
    ...rest,
    headers: { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  // const text = await res.text();
  // const data = text ? JSON.parse(text) : null;
  // if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* proxy ka non-JSON error page */ }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data?.error ?? (res.status >= 500 ? "Server is busy or restarting. Please try again in a moment." : `Request failed (${res.status})`),
    );
  }
  return data as T;
}

export interface DocumentDto {
  id: string;
  name: string;
  status: "processing" | "ready" | "failed";
  error: string | null;
  version: number;
  page_count: number | null;
  chunk_count: number;
  size_bytes: number;
  created_at: string;
}

export interface Citation {
  n: number;
  docName: string;
  docVersion: number;
  section: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  quote: string;
  chunkText: string;
  quoteStart: number;
  quoteEnd: number;
}

export interface Claim {
  text: string;
  citations: number[];
  flags: string[];
}

export interface AnswerPayload {
  status: "answered" | "not_found";
  claims: Claim[];
  citations: Citation[];
  caveat?: string;
  droppedClaims: number;
  reason?: string;
}

export interface MessageDto {
  id: string;
  role: "user" | "assistant";
  content: string;
  payload: AnswerPayload | null;
  stale: boolean;
  createdAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  updated_at: string;
}
