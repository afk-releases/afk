-- AFK-14482. An artefact: a document a product owns, written for readers
-- outside afk, and kept apart from the product's tree. Every tree read
-- leaves it out (`artefact = 0`), and a version carries the flag its write
-- had, as it carries the owner, so what a version leaves ahead of the hub
-- reads it too.
--
-- Set only on a product's own document: never a role's, never a client's,
-- a todo's or a session's. The code holds that (`DocOwner` in
-- store/docs.ts, and move_doc moves no artefact), not a CHECK: the release
-- before moves a document to any owner, an artefact included, and a CHECK
-- would refuse that move, narrowing what it writes (Verification standard
-- 2.3).
--
-- Expanding: a column with a default the release before never writes, so
-- its inserts take 0 and its reads ignore it.
ALTER TABLE documents ADD COLUMN artefact integer NOT NULL DEFAULT 0;
ALTER TABLE document_versions ADD COLUMN artefact integer NOT NULL DEFAULT 0;
