-- AFK-1969. Documents keep their versions: one row for every write a
-- document takes (created, edited, moved, accepted, deleted), and one for
-- the text a write found where no version holds it yet ('found'), so what
-- a write replaced is never lost from here on. Version n is the document as
-- it stood after write n.
--
-- Title, description and folder are kept whole. The text is a delta from
-- the version before (`doc-delta.ts`), or a full snapshot in `content`:
-- exactly one of the two. A write that keeps the text stores '=' as its
-- delta. `chain` is the length of
-- the deltas since the last snapshot, which a write weighs against the
-- text's length to decide whether to snapshot again, and `sha` the md5 of
-- the text the version rebuilds to, which tells a write whether the text it
-- replaces is the last version's.
--
-- The owner columns are the document's as they were at that write, and each
-- cascades from its owner. Nothing references `documents`, so a deleted
-- document's versions stay, under the owner it last had.
--
-- `documents.version` is the number of its newest version, bumped by the
-- write itself so two writes never take one number; 0 on a document no
-- version holds yet. `documents.accepted_version` is the version its last
-- acceptance accepted.
--
-- Expanding: a new table, and two columns with defaults the release before
-- neither reads nor writes. A document it writes during a roll keeps
-- `version` as it was, and the next write here finds its text by the hash.
ALTER TABLE documents ADD COLUMN version integer NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN accepted_version integer;

CREATE TABLE document_versions (
  document_id       text NOT NULL,
  version           integer NOT NULL,
  kind              text NOT NULL,
  title             text NOT NULL,
  description       text NOT NULL DEFAULT '',
  folder            text NOT NULL,
  content           text,
  delta             text,
  chain             integer NOT NULL DEFAULT 0,
  sha               text NOT NULL,
  added             integer NOT NULL DEFAULT 0,
  removed           integer NOT NULL DEFAULT 0,
  writer_session_id text,
  person_id         text,
  person_name       text,
  product_id        text REFERENCES products(id) ON DELETE CASCADE,
  client_id         text REFERENCES clients(id) ON DELETE CASCADE,
  todo_id           text REFERENCES todos(id) ON DELETE CASCADE,
  session_id        text REFERENCES sessions(id) ON DELETE CASCADE,
  role_job          text,
  record            integer NOT NULL DEFAULT 0,
  plan              integer NOT NULL DEFAULT 0,
  at                timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (document_id, version),
  CHECK (num_nonnulls(product_id, client_id, todo_id, session_id) = 1),
  CHECK ((content IS NULL) <> (delta IS NULL))
);
CREATE INDEX idx_document_versions_writer ON document_versions (writer_session_id);
CREATE INDEX idx_document_versions_product ON document_versions (product_id);
CREATE INDEX idx_document_versions_client ON document_versions (client_id);
CREATE INDEX idx_document_versions_todo ON document_versions (todo_id);
CREATE INDEX idx_document_versions_session ON document_versions (session_id);
