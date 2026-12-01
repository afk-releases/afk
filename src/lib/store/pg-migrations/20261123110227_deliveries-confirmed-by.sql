-- The session whose confirming call ran a delivery (AFK-9220): written as
-- the call moves it from evaluated to running, never by a call that came back
-- held. A delivery's session_id is the session that evaluated it, and since
-- 16 Nov about a quarter of deliveries were confirmed by another session (a
-- confirm wake, a stored Delivery item's Accept, a Promote session). The
-- Promote wake waits on this session while it is mid-turn, since its
-- delivery made the step after it due. Null on a delivery confirmed before
-- the column, or run by a person's press. Nullable, with no default or
-- backfill: the release before neither reads nor writes it.
ALTER TABLE deliveries ADD COLUMN confirmed_by text;
