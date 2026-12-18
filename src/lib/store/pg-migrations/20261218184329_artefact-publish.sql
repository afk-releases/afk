-- AFK-14487. Publishing an artefact's version to the client's Confluence.
--
-- `publish` is a managed product's use of one of its client's Confluence
-- connections, naming the connection alone, so its scope is the
-- connection's site. A product has at most one: its write replaces the one
-- standing, holding the product's row (`putUse`).
--
-- `document_versions.confluence` is where an artefact's version goes in
-- Confluence: JSON `{"space": "ARCH", "parent": "123"}`, a space key and a
-- parent page's id, never a URL or a host. NULL where the write named
-- none, so a version's place is that of the newest version at or before it
-- that names one, and `{}` is a write that cleared it.
--
-- `wiki_pages` gains the artefact whose page it is, the version afk
-- published there and the page's own version in Confluence as afk last
-- wrote it, so afk finds an artefact's page by the artefact, never by its
-- title, and refuses to write over an edit made in Confluence since. One
-- publish at a time writes it, under the claim below; the next step indexes
-- it by artefact.
--
-- artefact_publishes records each press: the version, the place, the
-- person, and how it ended. A row `publishing` is the claim a second press
-- can't take while it stands (a partial unique index), so two Admins
-- pressing at once never both write the page.
--
-- Expanding: the CHECK only widens, and the release before reads a
-- purpose it doesn't know as words alone; the new columns are nullable
-- and the release before neither reads nor writes them; the table is new.
ALTER TABLE connection_uses DROP CONSTRAINT connection_uses_purpose_check;
ALTER TABLE connection_uses ADD CONSTRAINT connection_uses_purpose_check CHECK (purpose IN ('import', 'land', 'mirror', 'tracker', 'wiki', 'deliver', 'read', 'publish'));

ALTER TABLE document_versions ADD COLUMN confluence text;

ALTER TABLE wiki_pages ADD COLUMN document_id text;
ALTER TABLE wiki_pages ADD COLUMN document_version integer;
ALTER TABLE wiki_pages ADD COLUMN page_version integer;

CREATE TABLE artefact_publishes (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  space       text NOT NULL,
  parent      text NOT NULL,
  state       text NOT NULL CHECK (state IN ('publishing', 'published', 'refused')),
  page_id     text,
  page_version integer,
  words       text,
  person_id   text,
  person_name text,
  at          timestamptz(3) NOT NULL,
  ended_at    timestamptz(3),
  seq         bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX idx_artefact_publishes_document ON artefact_publishes (document_id, at, seq);
CREATE UNIQUE INDEX idx_artefact_publishes_claim ON artefact_publishes (document_id) WHERE state = 'publishing';
