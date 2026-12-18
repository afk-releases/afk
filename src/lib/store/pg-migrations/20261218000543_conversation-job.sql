-- AFK-14297. Filing a conversation (part D of AFK-14150's plan). A filed
-- conversation is read by a `conversation` session: `reader_session_id` is
-- the session reading it, the newest where it was read again, and `read_at`
-- when that session recorded what it read, null until then, so the record
-- says "Not read yet" once its reader has ended without recording. A note on
-- how a team works names the conversation it came from (`conversation_id`),
-- null for a note a person typed.
-- Expanding: new columns only, which the release before neither reads nor
-- writes.
ALTER TABLE team_conversations ADD COLUMN reader_session_id text;
ALTER TABLE team_conversations ADD COLUMN read_at timestamptz(3);
ALTER TABLE team_notes ADD COLUMN conversation_id text;

-- The `conversation` job is no exploration: it is listed apart, as a Verify,
-- a click op's driver and the go-ahead check are (`OFF_EXPLORATIONS` in
-- domain/sessions.ts, which `exploration-standings.test.ts` pins this
-- function to). No session of the job exists before this release, so no row
-- moves.
-- contracts: 20261201000420 the function reads fewer sessions as explorations, and only those of a job no release before this one starts, so no write the release before makes is refused and no row it reads moves
CREATE OR REPLACE FUNCTION afk_explores(altitude text, mode text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT altitude IN ('product', 'client')
     AND (mode IS NULL OR mode NOT IN ('product_manager', 'ux_manager', 'tech_lead', 'ops_manager', 'security_lead', 'delivery_lead', 'architect', 'verify', 'click_op', 'go_ahead', 'conversation'))
$$;
