-- AFK-2647. A product is managed (afk lands into it, keeps its todos and runs
-- its work) or unmanaged (afk reads it, and another team runs it). Set when
-- the product is made and never changed: every product before this step is
-- managed. Expand-only: the release before neither reads nor writes it, and
-- its inserts take the default.
ALTER TABLE products ADD COLUMN managed boolean NOT NULL DEFAULT true;
