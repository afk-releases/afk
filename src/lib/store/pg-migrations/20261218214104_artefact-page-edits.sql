-- AFK-14492. An edit someone made in Confluence to a page afk published,
-- brought back to its artefact.
--
-- A publish refused because the page moved on from the version afk wrote
-- keeps what it read of the page then: its Confluence version, who made it
-- and when, the version of the artefact afk had published there, and its
-- body read back as markdown (NULL where it couldn't be read, such as a
-- body past the read's cap). The newest refused press holding an edit is
-- the edit the artefact's page shows.
--
-- A person decides it: `taken`, with the artefact's version that took it
-- in, or `turned_down`, the only two values the decision route writes. No
-- CHECK holds them, since a CHECK new on an existing table reads to the
-- store's contraction guard as a contraction. Once decided, a later
-- publish may write over the page while it still stands at that
-- Confluence version, and no other.
--
-- Expanding: the columns are nullable and the release before neither
-- reads nor writes them.
ALTER TABLE artefact_publishes ADD COLUMN edit_page_version integer;
ALTER TABLE artefact_publishes ADD COLUMN edit_by text;
ALTER TABLE artefact_publishes ADD COLUMN edit_at timestamptz(3);
ALTER TABLE artefact_publishes ADD COLUMN edit_base integer;
ALTER TABLE artefact_publishes ADD COLUMN edit_body text;
ALTER TABLE artefact_publishes ADD COLUMN decision text;
ALTER TABLE artefact_publishes ADD COLUMN decided_by_id text;
ALTER TABLE artefact_publishes ADD COLUMN decided_by_name text;
ALTER TABLE artefact_publishes ADD COLUMN decided_at timestamptz(3);
ALTER TABLE artefact_publishes ADD COLUMN taken_version integer;
