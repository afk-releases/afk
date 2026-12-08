-- The person a withheld push was kept from (AFK-13420): on a hub, an Inbox
-- push leaves out each addressee who has seen the item or has its session on
-- screen, and keeps a withheld row for each, naming them. Null on every other
-- row: a sent row names its people in `devices`. Expanding: the release
-- before neither reads nor writes it.
ALTER TABLE push_log ADD COLUMN person_id text;
