-- Who added a product's use of a connection, where a proof's steps did
-- (AFK-13709): "a proof's steps · <ref>", so the steps replace, change and
-- remove only a use they added. A person's use carries null, as every row
-- written before this step does.
-- Expanding: a column the release before neither reads nor writes.
ALTER TABLE connection_uses ADD COLUMN added_by text;
