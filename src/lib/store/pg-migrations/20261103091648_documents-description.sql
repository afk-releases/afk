-- AFK-1970 (P4 of AFK-1883's plan): a document's one line on what it
-- covers, which listings show beside its title so a session can choose
-- what to read without opening it, and the Docs tree shows under each
-- title. Empty where nobody has written one yet; the search vector is left
-- alone, so search still matches on title and content.
ALTER TABLE documents ADD COLUMN description text NOT NULL DEFAULT '';
