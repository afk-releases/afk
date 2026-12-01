-- AFK-2722. The places the accessibility check couldn't draw, each with
-- why: a page of one thing the board holds none of, and a list whose link
-- drew another in its place. It keeps no findings there, so the next read
-- that draws one calls what it finds there new. The release before writes
-- none, so it defaults to none, which is what it recorded.
ALTER TABLE a11y_checks ADD COLUMN undrawn jsonb NOT NULL DEFAULT '[]'::jsonb;
