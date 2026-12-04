-- AFK-13014. Each session's needs_you rests, one narrow row per `rest` event
-- whose state is needs_you, so the ops manager's tab reads the newest of its
-- sessions' from a table of a few thousand rows rather than seeking every
-- rest of each of its sessions among the board's transcripts, a heap page of
-- session_events apiece. A trigger writes them, so every writer of a rest,
-- the release before this one included, keeps them whole. `at` is the
-- event's own created_at, so `(seq, at)` is the event's whole key.
-- contracts: 1 the trigger refuses no write any release makes, since a rest's session is its event's, and it only adds rows to needs_you_rests, which no release before this one reads or writes
CREATE TABLE needs_you_rests (
  session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq        bigint NOT NULL,
  at         timestamptz(3) NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX idx_needs_you_rests_at ON needs_you_rests (at);

CREATE FUNCTION afk_needs_you_rest() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO needs_you_rests (session_id, seq, at)
  VALUES (NEW.session_id, NEW.seq, NEW.created_at)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE TRIGGER needs_you_rests_written AFTER INSERT ON session_events
  FOR EACH ROW WHEN (NEW.type = 'rest' AND NEW.payload ->> 'state' = 'needs_you')
  EXECUTE FUNCTION afk_needs_you_rest();
