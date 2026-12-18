-- AFK-14486. Sending an artefact's version for review: a link to that one
-- version on the design origin, the PNGs of its mermaid diagrams the
-- sender's browser drew, and each send, by link or by print.
--
-- artefact_shares is design_shares' shape for an artefact's version: a
-- random token stored, so a revoke ends it at once. `purpose` is `link`
-- for a link a person hands out, or `print` for the one-hour link Print
-- for review opens and prints, which the dialog never lists.
--
-- artefact_diagrams keeps one PNG per distinct mermaid fence of a version,
-- by the SHA-256 of the fence's source, as the converter names its
-- attachment (`diagramFile`).
--
-- artefact_reviews records each send: the version, how, the link it made,
-- and the person who sent it, diagrams included.
--
-- `seq` on the links and the sends breaks a tie at one time by insertion,
-- so two stamped in the same millisecond still read newest first.
--
-- Expanding: three new tables the release before never reads.
CREATE TABLE artefact_shares (
  id                     text PRIMARY KEY,
  token                  text NOT NULL UNIQUE,
  document_id            text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version                integer NOT NULL,
  purpose                text NOT NULL CHECK (purpose IN ('link', 'print')),
  expires_at             timestamptz(3) NOT NULL,
  created_at             timestamptz(3) NOT NULL,
  created_by_person_id   text,
  created_by_person_name text,
  revoked_at             timestamptz(3),
  revoked_by_person_id   text,
  revoked_by_person_name text,
  seq                    bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX idx_artefact_shares_document ON artefact_shares (document_id);

CREATE TABLE artefact_diagrams (
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  hash        text NOT NULL,
  bytes       bytea NOT NULL,
  created_at  timestamptz(3) NOT NULL,
  PRIMARY KEY (document_id, version, hash)
);

CREATE TABLE artefact_reviews (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  how         text NOT NULL CHECK (how IN ('link', 'print')),
  share_id    text NOT NULL REFERENCES artefact_shares(id) ON DELETE CASCADE,
  at          timestamptz(3) NOT NULL,
  person_id   text,
  person_name text,
  seq         bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX idx_artefact_reviews_document ON artefact_reviews (document_id, at, seq);
