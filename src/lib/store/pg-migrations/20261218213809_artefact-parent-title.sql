-- AFK-14528. The title of the page an artefact's page sits under, as the
-- publish's own check of the parent read it in Confluence, so the
-- artefact's Confluence row names the parent by title. NULL until a
-- publish has read it, and the row names the parent by its id.
--
-- Expanding: the column is nullable, and the release before neither reads
-- nor writes it.
ALTER TABLE wiki_pages ADD COLUMN parent_title text;
