-- Each host owns a separate game snapshot, pack library and credentials.
CREATE TABLE IF NOT EXISTS hosted_sessions (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  admin_password text NOT NULL,
  entry_password text,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed boolean NOT NULL DEFAULT false,
  state jsonb,
  packs jsonb NOT NULL DEFAULT '[]'::jsonb
);
