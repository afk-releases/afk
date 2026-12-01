-- AFK-5068. A filer that can't write the todo it filed (another client's
-- session, with no editing grant on this product) answers the Delivery
-- lead's ask with `no_longer` or `changed` as the todo stands, the act in
-- its line, and the Delivery lead makes that act. `lead_acts` marks such an
-- answer, and `acted_at`/`acted_by_session_id` record when the Delivery lead
-- said it had made it, so read_upkeep lists it under `actOn` until then.
-- Expanding: the release before neither reads nor writes them.
ALTER TABLE stale_asks ADD COLUMN lead_acts boolean NOT NULL DEFAULT false;
ALTER TABLE stale_asks ADD COLUMN acted_at timestamptz(3);
ALTER TABLE stale_asks ADD COLUMN acted_by_session_id text;
