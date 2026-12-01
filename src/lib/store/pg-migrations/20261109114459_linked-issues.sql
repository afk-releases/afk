-- AFK-2655. Filing upstream: what afk files in an unmanaged product's
-- tracker and wiki, through the Working agreement's gates.
--
-- A linked todo is a third kind of hold beside an ask and a trust todo: the
-- todo afk makes on the unmanaged product's list for each issue it files
-- there. `issue` carries the issue as the tracker names it (its key and
-- URL), the connection it was filed through, whether it went by the
-- confidential route, and the managed work it was filed for. Null on every
-- other todo.
-- Expanding: a widened CHECK and a new nullable column. Nothing writes
-- 'issue' before this release, so no older row holds it, and the release
-- before reads none until this one files.
ALTER TABLE todos DROP CONSTRAINT IF EXISTS todos_hold_check;
ALTER TABLE todos ADD CONSTRAINT todos_hold_check CHECK (hold IS NULL OR hold IN ('ask','trust','issue'));
ALTER TABLE todos ADD COLUMN issue jsonb;

-- The Working agreement's paused state: when the team's stop label paused
-- it, or null while it isn't. Defined here and set by the issue sweep
-- (AFK-2656); the terms gate refuses every write while it is set.
-- Expanding: a new nullable column.
ALTER TABLE products ADD COLUMN agreement_paused_at timestamptz(3);

-- The pages afk made in an unmanaged product's wiki, the only ones it may
-- update: one per title under the agreement's parent, in the wiki the
-- connection reached when it was made.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE wiki_pages (
  id                  text PRIMARY KEY,
  product_id          text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  tool                text NOT NULL,
  place               text NOT NULL,
  page_id             text NOT NULL,
  url                 text NOT NULL,
  parent              text NOT NULL,
  title               text NOT NULL,
  created_by_session  text,
  created_at          timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  updated_at          timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE UNIQUE INDEX idx_wiki_pages_title ON wiki_pages (product_id, tool, place, title);
