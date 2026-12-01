-- Who accepted a delivery (AFK-9669), beside accepted_at, when: the person
-- whose answer to a stored Delivery item, yes on a live card, or press of
-- Install now let it go, and their name then, as a stored card's answer keeps
-- person_id and person_name. History names them where they'd show on the
-- product's People card. Null on a delivery no person accepted, and on one
-- accepted before the columns. Nullable, with no default or backfill: the
-- release before neither reads nor writes them.
ALTER TABLE deliveries ADD COLUMN accepted_by text;
ALTER TABLE deliveries ADD COLUMN accepted_by_name text;
