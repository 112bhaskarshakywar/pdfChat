-- Schema + row level security. Runs as the DB owner (MIGRATION_DATABASE_URL).
-- The app connects as `app_user`, a NON-owner role without BYPASSRLS, so RLS always applies.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower ON users (lower(email));

-- Opaque session tokens: only a SHA-256 hash is stored, so a DB leak cannot be replayed.
CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  mime         text NOT NULL,
  size_bytes   integer NOT NULL,
  content_hash text NOT NULL,
  status       text NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
  error        text,
  version      integer NOT NULL DEFAULT 1,
  -- If set, when this upload becomes ready it atomically replaces that document.
  replaces_id  uuid,
  page_count   integer,
  chunk_count  integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  ready_at     timestamptz
);
-- At most one READY document per (user, filename): a re-upload can never coexist with the old one.
CREATE UNIQUE INDEX documents_one_ready_per_name ON documents (user_id, lower(name)) WHERE status = 'ready';
CREATE INDEX documents_user_status ON documents (user_id, status);

CREATE TABLE chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ord         integer NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('text', 'table')),
  section     text,
  page_start  integer,
  page_end    integer,
  content     text NOT NULL,
  embedding   vector(384) NOT NULL,
  -- 'simple' config: language-neutral (documents may be in any language).
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(section, '') || ' ' || content)) STORED
);
CREATE INDEX chunks_user_doc ON chunks (user_id, document_id, ord);
CREATE INDEX chunks_tsv ON chunks USING gin (tsv);
-- No ANN (HNSW/IVF) index on purpose: with per-user filtering, approximate indexes can silently
-- drop results. Exact scan over one user's rows is correct and fast enough at v1 scale.

CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user ON conversations (user_id, updated_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text NOT NULL,          -- plain-text rendering
  payload         jsonb,                  -- assistant only: verified claims + citation snapshots
  reply_to        uuid,                   -- assistant only: the user message it answers
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conv ON messages (conversation_id, created_at);

-- Which documents an answer was derived from. document_id becomes NULL when the source was
-- REPLACED by a newer version (answer is then flagged stale). Explicit deletion removes the
-- answer entirely (see deleteDocument in services/documents.ts).
CREATE TABLE message_sources (
  message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid REFERENCES documents(id) ON DELETE SET NULL,
  doc_name    text NOT NULL,
  doc_version integer NOT NULL
);
CREATE INDEX message_sources_msg ON message_sources (message_id);
CREATE INDEX message_sources_doc ON message_sources (document_id);

-- ---------- Row level security ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents', 'chunks', 'conversations', 'messages', 'message_sources'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid) WITH CHECK (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)',
      t || '_isolation', t);
  END LOOP;
END $$;

-- ---------- Grants to the runtime role ----------
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
