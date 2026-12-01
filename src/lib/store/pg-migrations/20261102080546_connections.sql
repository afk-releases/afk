-- AFK-2649. An unmanaged product's connections: its team's code host,
-- tracker and wiki, at most one of each, through which afk reaches them as
-- itself. A row says which tool, where (`place`: repos, a project, a space),
-- whether the tracker is public, and who the identity check found the
-- credential to be. Never the credential: `credential_ref` names where
-- afk's server holds it (`connections/credential.ts`).
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE connections (
  id              text PRIMARY KEY,
  product_id      text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('code', 'tracker', 'wiki')),
  tool            text NOT NULL,
  place           text NOT NULL,
  public          boolean NOT NULL DEFAULT false,
  identity_kind   text NOT NULL CHECK (identity_kind IN ('service', 'app')),
  identity_name   text NOT NULL,
  credential_ref  text NOT NULL,
  lapses_at       timestamptz(3),
  checked_at      timestamptz(3) NOT NULL,
  created_at      timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE UNIQUE INDEX idx_connections_kind ON connections (product_id, kind);
