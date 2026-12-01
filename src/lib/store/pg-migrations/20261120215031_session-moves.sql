-- AFK-5795. Each session's status moves, one narrow row per `status` and
-- `session_ended` event, so a read of every Do's live stretches over 16 days
-- (the projection's averages, a cell's use) takes a few hundred pages rather
-- than a heap page for each of tens of thousands of status rows scattered
-- among every session's transcript. A trigger writes them, so every writer of
-- those events, the release before this one included, keeps them whole.
-- `ended` marks a `session_ended` row, whose `status` is null; a `status`
-- row's `status` is its payload's, as the readers took it from the event.
-- contracts: 1 the trigger refuses no write any release makes, since a move's session is its event's, and it only adds rows to session_moves, which no release before this one reads or writes
CREATE TABLE session_moves (
  session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq        bigint NOT NULL,
  at         timestamptz(3) NOT NULL,
  ended      boolean NOT NULL,
  status     text,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX idx_session_moves_at ON session_moves (at);

CREATE FUNCTION afk_session_move() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO session_moves (session_id, seq, at, ended, status)
  VALUES (NEW.session_id, NEW.seq, NEW.created_at, NEW.type = 'session_ended',
          CASE WHEN NEW.type = 'status' THEN NEW.payload #>> '{status}' END)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE TRIGGER session_moves_written AFTER INSERT ON session_events
  FOR EACH ROW WHEN (NEW.type IN ('status', 'session_ended'))
  EXECUTE FUNCTION afk_session_move();
