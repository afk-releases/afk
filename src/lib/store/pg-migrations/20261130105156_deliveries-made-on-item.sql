-- The stored Delivery item afk's own confirming call rested on (AFK-11872),
-- where afk made the call on a person's Accept of it (AFK-11137) rather than
-- a session: that delivery's maker is afk, so confirmed_by stays null, job
-- stays the evaluation's (who asked), and accepted_by names the person.
-- Null on every other delivery. Nullable, with no default or backfill: the
-- release before neither reads nor writes it.
ALTER TABLE deliveries ADD COLUMN made_on_item text;
