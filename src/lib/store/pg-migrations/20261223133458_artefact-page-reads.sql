-- AFK-14937. An artefact taking over a Confluence page someone made by hand.
--
-- An artefact's place may name the page it takes over (`"page"` in
-- `document_versions.confluence`'s JSON, a page id alone). Before afk has
-- written that page, a person who is an Admin of the product either
-- replaces it or presses Merge first.
--
-- A Replace is a publish: `replaced_page_version` is the page's Confluence
-- version afk wrote over, NULL on every publish of a page afk made.
--
-- Merge first publishes nothing: `artefact_page_reads` keeps the page as
-- afk read it then, its version, title, who made it, who last changed it
-- and when, and its body read back as markdown, with the person who
-- pressed. It is the client's words, which a session reads only as data.
-- The newest read is the one read_doc gives, until afk writes the page.
--
-- Expanding: the column is nullable and the release before neither reads
-- nor writes it; the table is new.
ALTER TABLE artefact_publishes ADD COLUMN replaced_page_version integer;

CREATE TABLE artefact_page_reads (
  id           text PRIMARY KEY,
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_id      text NOT NULL,
  page_version integer NOT NULL,
  title        text NOT NULL,
  created_by   text,
  edited_by    text,
  edited_at    timestamptz(3),
  body         text NOT NULL,
  person_id    text,
  person_name  text,
  at           timestamptz(3) NOT NULL,
  seq          bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX idx_artefact_page_reads_document ON artefact_page_reads (document_id, at, seq);
