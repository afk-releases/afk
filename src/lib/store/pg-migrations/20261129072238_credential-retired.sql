-- AFK-11139. When a product's credential was left naming no open todo, at
-- the close of the last: the row stays as the record of what the key was
-- for and reaches no session, its content kept until a person removes the
-- row or the ops manager retires it. Null on every other row.
--
-- Expanding: the release before neither reads nor writes it.
ALTER TABLE credentials ADD COLUMN retired_at timestamptz(3);
