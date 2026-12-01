-- AFK-8570. Where each exploration stands, kept: what Explorations' list
-- sorts every exploration by (`explorationPlace`), on one narrow row an
-- exploration, so a look reads those rows packed together rather than five
-- seeks of session_events and a sessions page for each exploration ever
-- made. A row holds the session's own fields the place reads, and its newest
-- rest, its newest End by a person and its newest write by a person (a
-- message, an answer on a live card or on a stored one), each by seq, as
-- `explorationStandings` reads them from the events.
--
-- Written by triggers on the rows themselves, so no writer skips it: the
-- release before keeps it right through an Install now's roll and while a
-- hub's standby waits. The triggers never refuse or fail a write: nothing in
-- them can raise, and an event of a session with no row (a Do's, a role's)
-- updates nothing. Each event's update keeps the newer of the row's and its
-- own by seq, so events committed out of seq order leave the newest.
--
-- An exploration is a session at product or client altitude whose job is
-- none of the standing roles' and not a Verify's (`OFF_EXPLORATIONS` in
-- domain/sessions.ts), which `exploration-standings.test.ts` pins this
-- function to. No code changes a session's altitude or job after its insert,
-- so a row is made at the insert and never moved.
-- contracts: 20261120205546 the triggers refuse no write the release before makes and write only exploration_standings, which it neither reads nor writes
CREATE FUNCTION afk_explores(altitude text, mode text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT altitude IN ('product', 'client')
     AND (mode IS NULL OR mode NOT IN ('product_manager', 'ux_manager', 'tech_lead', 'ops_manager', 'security_lead', 'delivery_lead', 'architect', 'verify'))
$$;

CREATE TABLE exploration_standings (
  session_id         text PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  created_at         timestamptz NOT NULL,
  altitude           text NOT NULL,
  attach_id          text NOT NULL,
  presence_last_turn integer,
  -- Whether afk holds its resume handle (sessions.cli_session_id).
  handle             boolean NOT NULL,
  rest_state         text,
  rest_seq           bigint,
  rest_at            timestamptz,
  ended_seq          bigint,
  written_seq        bigint,
  written_at         timestamptz
);

CREATE FUNCTION exploration_standings_born() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO exploration_standings (session_id, created_at, altitude, attach_id, presence_last_turn, handle)
  VALUES (NEW.id, NEW.created_at, NEW.altitude, NEW.attach_id, NEW.presence_last_turn, NEW.cli_session_id IS NOT NULL)
  ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

CREATE FUNCTION exploration_standings_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE exploration_standings
     SET presence_last_turn = NEW.presence_last_turn, handle = NEW.cli_session_id IS NOT NULL
   WHERE session_id = NEW.id;
  RETURN NULL;
END
$$;

CREATE FUNCTION exploration_standings_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type = 'rest' THEN
    UPDATE exploration_standings
       SET rest_state = NEW.payload ->> 'state', rest_seq = NEW.seq, rest_at = NEW.created_at
     WHERE session_id = NEW.session_id AND (rest_seq IS NULL OR rest_seq < NEW.seq);
  ELSIF NEW.type = 'session_ended' THEN
    UPDATE exploration_standings
       SET ended_seq = NEW.seq
     WHERE session_id = NEW.session_id AND (ended_seq IS NULL OR ended_seq < NEW.seq);
  ELSE
    UPDATE exploration_standings
       SET written_seq = NEW.seq, written_at = NEW.created_at
     WHERE session_id = NEW.session_id AND (written_seq IS NULL OR written_seq < NEW.seq);
  END IF;
  RETURN NULL;
END
$$;

-- Every exploration as its events stand. Run before the triggers, so
-- neither sessions nor the events' table is held while it reads them cold,
-- and again once the triggers hold both, warm, for what the release before
-- wrote in between.
CREATE FUNCTION exploration_standings_fill() RETURNS void LANGUAGE sql AS $$
  INSERT INTO exploration_standings
  SELECT s.id, s.created_at, s.altitude, s.attach_id, s.presence_last_turn, s.cli_session_id IS NOT NULL,
         r.payload ->> 'state', r.seq, r.created_at, e.seq, w.seq, w.created_at
    FROM sessions s
    LEFT JOIN LATERAL (SELECT payload, seq, created_at FROM session_events
                        WHERE session_id = s.id AND type = 'rest' ORDER BY seq DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT seq FROM session_events
                        WHERE session_id = s.id AND type = 'session_ended' AND payload ->> 'by' = 'you'
                        ORDER BY seq DESC LIMIT 1) e ON true
    LEFT JOIN LATERAL (SELECT seq, created_at FROM (
                         (SELECT seq, created_at FROM session_events
                           WHERE session_id = s.id AND type = 'user_input' ORDER BY seq DESC LIMIT 1)
                         UNION ALL
                         (SELECT seq, created_at FROM session_events
                           WHERE session_id = s.id AND type = 'question_answered' ORDER BY seq DESC LIMIT 1)
                         UNION ALL
                         (SELECT seq, created_at FROM session_events
                           WHERE session_id = s.id AND type = 'sitting_answered' ORDER BY seq DESC LIMIT 1)
                       ) written ORDER BY seq DESC LIMIT 1) w ON true
   WHERE afk_explores(s.altitude, s.mode)
  ON CONFLICT (session_id) DO UPDATE SET
    presence_last_turn = EXCLUDED.presence_last_turn, handle = EXCLUDED.handle,
    rest_state = EXCLUDED.rest_state, rest_seq = EXCLUDED.rest_seq, rest_at = EXCLUDED.rest_at,
    ended_seq = EXCLUDED.ended_seq, written_seq = EXCLUDED.written_seq, written_at = EXCLUDED.written_at
$$;

SELECT exploration_standings_fill();
CREATE TRIGGER exploration_standings_born AFTER INSERT ON sessions
  FOR EACH ROW WHEN (afk_explores(NEW.altitude, NEW.mode)) EXECUTE FUNCTION exploration_standings_born();
CREATE TRIGGER exploration_standings_turn AFTER UPDATE OF presence_last_turn, cli_session_id ON sessions
  FOR EACH ROW WHEN (afk_explores(NEW.altitude, NEW.mode)
    AND (OLD.presence_last_turn IS DISTINCT FROM NEW.presence_last_turn OR (OLD.cli_session_id IS NULL) <> (NEW.cli_session_id IS NULL)))
  EXECUTE FUNCTION exploration_standings_turn();
-- On the partitioned table, so every partition made later has it too.
CREATE TRIGGER exploration_standings_event AFTER INSERT ON session_events
  FOR EACH ROW WHEN (NEW.type IN ('rest', 'user_input', 'question_answered', 'sitting_answered')
    OR (NEW.type = 'session_ended' AND NEW.payload ->> 'by' = 'you'))
  EXECUTE FUNCTION exploration_standings_event();
SELECT exploration_standings_fill();

-- An open todo's filer, which Delivering reads for every exploration: an
-- index of a few pages, where the open todos' rows are hundreds. Built
-- after the fills, so todos is held only while it builds.
CREATE INDEX idx_todos_open_creator ON todos (creator_session_id) WHERE state = 'open';
