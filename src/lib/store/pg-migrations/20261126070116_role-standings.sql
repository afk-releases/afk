-- AFK-10422. What a row on a role's Sessions list reads of a role session's
-- events, kept as AFK-8570 and AFK-8839 keep an exploration's: its standing
-- (newest rest, newest End by a person, newest write by a person, handle and
-- presence) on one narrow row a role session in role_standings, and its
-- newest event, wakes and first prompt on the rows exploration_latest and
-- exploration_prompts already keep. A role's page then reads its rows by id,
-- where it sought eleven times into session_events for each.
--
-- Not on exploration_standings, which `/api/status` and `/api/overview` read
-- whole for the rail's count of explorations: role_standings is read only by
-- a page's ids.
--
-- Written by triggers, as exploration_standings is, so no writer skips them:
-- a row at the session's insert, and each event's update keeps the newer by
-- seq, so events committed out of seq order leave the newest. Nothing in
-- them can raise, and an event of a session with no row updates nothing.
-- exploration_latest_event already fires on every event and updates a row
-- only where one is kept, so a role session's row there needs only its
-- birth trigger to take role sessions too.
--
-- The fills take each role's 40 newest sessions on each place, its first two
-- pages (`SESSION_PAGE`), and every one born from the triggers on. An older
-- session has no kept row, so a page that loads it seeks its events, one
-- seek a type, as before. Every seek reads one type alone, from the
-- session's birth on, so it stops at the first row it finds rather than
-- walking a session's events back from its newest.
-- The release before reads a role session's new exploration_latest row
-- through `explorationLatest`, which takes the newest rest's seq only from
-- exploration_standings, so it reads that row with no rest: while it serves,
-- a role session's newest wake can show as running after a rest. Nothing
-- else it reads or writes changes, and that is all a rolling install or a
-- rollback to it shows.
-- contracts: 20261126070116 the triggers refuse no write the release before makes; it reads role sessions' new exploration_latest rows without their rest seq, which shows an earlier wake as running on a role's page while it serves
CREATE FUNCTION afk_role(altitude text, mode text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT altitude IN ('product', 'client')
     AND mode IN ('product_manager', 'ux_manager', 'tech_lead', 'ops_manager', 'security_lead', 'delivery_lead', 'architect')
$$;

CREATE TABLE role_standings (
  session_id         text PRIMARY KEY,
  created_at         timestamptz NOT NULL,
  altitude           text NOT NULL,
  attach_id          text NOT NULL,
  presence_last_turn integer,
  -- Whether afk holds its resume handle (sessions.cli_session_id), and whether it is a Kiro conversation's.
  handle             boolean NOT NULL,
  kiro               boolean NOT NULL DEFAULT false,
  rest_state         text,
  rest_seq           bigint,
  rest_at            timestamptz,
  ended_seq          bigint,
  written_seq        bigint,
  written_at         timestamptz
);

CREATE FUNCTION role_standings_born() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO role_standings (session_id, created_at, altitude, attach_id, presence_last_turn, handle, kiro)
  VALUES (NEW.id, NEW.created_at, NEW.altitude, NEW.attach_id, NEW.presence_last_turn, NEW.cli_session_id IS NOT NULL,
          COALESCE(left(NEW.cli_session_id, 5) = 'sess_', false))
  ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

CREATE FUNCTION role_standings_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE role_standings
     SET presence_last_turn = NEW.presence_last_turn, handle = NEW.cli_session_id IS NOT NULL,
         kiro = COALESCE(left(NEW.cli_session_id, 5) = 'sess_', false)
   WHERE session_id = NEW.id;
  RETURN NULL;
END
$$;

CREATE FUNCTION role_standings_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type = 'rest' THEN
    UPDATE role_standings
       SET rest_state = NEW.payload ->> 'state', rest_seq = NEW.seq, rest_at = NEW.created_at
     WHERE session_id = NEW.session_id AND (rest_seq IS NULL OR rest_seq < NEW.seq);
  ELSIF NEW.type = 'session_ended' THEN
    UPDATE role_standings
       SET ended_seq = NEW.seq
     WHERE session_id = NEW.session_id AND (ended_seq IS NULL OR ended_seq < NEW.seq);
  ELSE
    UPDATE role_standings
       SET written_seq = NEW.seq, written_at = NEW.created_at
     WHERE session_id = NEW.session_id AND (written_seq IS NULL OR written_seq < NEW.seq);
  END IF;
  RETURN NULL;
END
$$;

-- The role sessions the fills keep: each role's 40 newest on each place,
-- and every one already kept, so the warm fill brings up to date a row the
-- cold fill wrote for a session that a newer one has since pushed past 40.
CREATE FUNCTION role_kept_sessions() RETURNS TABLE (id text, created_at timestamptz) LANGUAGE sql STABLE AS $$
  SELECT id, created_at FROM (
    SELECT s.id, s.created_at,
           row_number() OVER (PARTITION BY s.altitude, s.attach_id, s.mode ORDER BY s.created_at DESC, s.id DESC) AS n
      FROM sessions s
     WHERE afk_role(s.altitude, s.mode)
  ) r
   WHERE n <= 40
  UNION
  SELECT session_id, created_at FROM role_standings
$$;

-- Those sessions as their events stand, each seek one type's from the
-- session's birth on. Run before the keys and the triggers, each of which
-- holds writes to sessions or the events' table until the step commits, so
-- the cold read holds neither; and again once they hold both, warm, for what
-- the release before wrote in between.
CREATE FUNCTION role_kept_fill() RETURNS void LANGUAGE sql AS $$
  INSERT INTO role_standings
  SELECT s.id, s.created_at, s.altitude, s.attach_id, s.presence_last_turn, s.cli_session_id IS NOT NULL,
         COALESCE(left(s.cli_session_id, 5) = 'sess_', false),
         r.payload ->> 'state', r.seq, r.created_at, e.seq, w.seq, w.created_at
    FROM role_kept_sessions() k
    JOIN sessions s ON s.id = k.id
    LEFT JOIN LATERAL (SELECT payload, seq, created_at FROM session_events
                        WHERE session_id = s.id AND type = 'rest' AND created_at >= s.created_at - interval '1 day'
                        ORDER BY seq DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT seq FROM session_events
                        WHERE session_id = s.id AND type = 'session_ended' AND payload ->> 'by' = 'you'
                          AND created_at >= s.created_at - interval '1 day'
                        ORDER BY seq DESC LIMIT 1) e ON true
    LEFT JOIN LATERAL (SELECT f.seq, f.created_at
                         FROM (VALUES ('user_input'), ('question_answered'), ('sitting_answered')) AS t(type)
                         CROSS JOIN LATERAL (SELECT seq, created_at FROM session_events
                                              WHERE session_id = s.id AND type = t.type AND created_at >= s.created_at - interval '1 day'
                                              ORDER BY seq DESC LIMIT 1) f
                        ORDER BY f.seq DESC LIMIT 1) w ON true
  ON CONFLICT (session_id) DO UPDATE SET
    presence_last_turn = EXCLUDED.presence_last_turn, handle = EXCLUDED.handle, kiro = EXCLUDED.kiro,
    rest_state = EXCLUDED.rest_state, rest_seq = EXCLUDED.rest_seq, rest_at = EXCLUDED.rest_at,
    ended_seq = EXCLUDED.ended_seq, written_seq = EXCLUDED.written_seq, written_at = EXCLUDED.written_at;
  INSERT INTO exploration_latest
  SELECT s.id, l.seq, l.created_at,
         w.type, w.seq, w.created_at,
         CASE WHEN json_typeof(w.payload -> 'todo') = 'string' THEN w.payload ->> 'todo' END,
         json_typeof(w.payload -> 'looseEnd') = 'boolean' AND w.payload ->> 'looseEnd' = 'true',
         CASE WHEN json_typeof(w.payload -> 'delivered') = 'string' THEN w.payload ->> 'delivered' END,
         CASE WHEN json_typeof(w.payload -> 'from') = 'string' THEN w.payload ->> 'from' END,
         r.type, r.seq, r.created_at,
         CASE WHEN json_typeof(r.payload -> 'todo') = 'string' THEN r.payload ->> 'todo' END,
         json_typeof(r.payload -> 'looseEnd') = 'boolean' AND r.payload ->> 'looseEnd' = 'true',
         CASE WHEN json_typeof(r.payload -> 'delivered') = 'string' THEN r.payload ->> 'delivered' END
    FROM role_kept_sessions() k
    JOIN sessions s ON s.id = k.id
    LEFT JOIN LATERAL (SELECT seq, created_at FROM session_events
                        WHERE session_id = s.id AND created_at >= s.created_at - interval '1 day' ORDER BY seq DESC LIMIT 1) l ON true
    LEFT JOIN LATERAL (SELECT f.type, f.seq, f.created_at, f.payload
                         FROM (VALUES ('user_input'), ('questions_routed'), ('work_review'), ('turn_woken'),
                                      ('peer_message_revived'), ('peer_message_relayed')) AS t(type)
                         CROSS JOIN LATERAL (SELECT type, seq, created_at, payload FROM session_events
                                              WHERE session_id = s.id AND type = t.type AND created_at >= s.created_at - interval '1 day'
                                              ORDER BY seq DESC LIMIT 1) f
                        ORDER BY f.seq DESC LIMIT 1) w ON true
    LEFT JOIN LATERAL (SELECT f.type, f.seq, f.created_at, f.payload
                         FROM (VALUES ('questions_routed'), ('work_review')) AS t(type)
                         CROSS JOIN LATERAL (SELECT type, seq, created_at, payload FROM session_events
                                              WHERE session_id = s.id AND type = t.type AND created_at >= s.created_at - interval '1 day'
                                              ORDER BY seq DESC LIMIT 1) f
                        ORDER BY f.seq DESC LIMIT 1) r ON true
  ON CONFLICT (session_id) DO UPDATE SET
    last_seq = EXCLUDED.last_seq, last_at = EXCLUDED.last_at,
    wake_type = EXCLUDED.wake_type, wake_seq = EXCLUDED.wake_seq, wake_at = EXCLUDED.wake_at,
    wake_todo = EXCLUDED.wake_todo, wake_loose_end = EXCLUDED.wake_loose_end,
    wake_delivered = EXCLUDED.wake_delivered, wake_from = EXCLUDED.wake_from,
    routed_type = EXCLUDED.routed_type, routed_seq = EXCLUDED.routed_seq, routed_at = EXCLUDED.routed_at,
    routed_todo = EXCLUDED.routed_todo, routed_loose_end = EXCLUDED.routed_loose_end,
    routed_delivered = EXCLUDED.routed_delivered;
  INSERT INTO exploration_prompts
  SELECT s.id, f.seq, f.created_at, CASE WHEN json_typeof(f.payload -> 'text') = 'string' THEN f.payload ->> 'text' END
    FROM role_kept_sessions() k
    JOIN sessions s ON s.id = k.id
    CROSS JOIN LATERAL (SELECT seq, created_at, payload FROM session_events
                         WHERE session_id = s.id AND type = 'user_input' AND created_at >= s.created_at - interval '1 day'
                         ORDER BY seq LIMIT 1) f
  ON CONFLICT (session_id) DO UPDATE SET seq = EXCLUDED.seq, at = EXCLUDED.at, prompt = EXCLUDED.prompt;
$$;

SELECT role_kept_fill();
-- NOT VALID: a session the release before deleted since the cold fill leaves
-- a row no read reaches, where checking the rows would fail the step.
ALTER TABLE role_standings ADD FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE NOT VALID;
CREATE TRIGGER role_standings_born AFTER INSERT ON sessions
  FOR EACH ROW WHEN (afk_role(NEW.altitude, NEW.mode)) EXECUTE FUNCTION role_standings_born();
CREATE TRIGGER role_standings_turn AFTER UPDATE OF presence_last_turn, cli_session_id ON sessions
  FOR EACH ROW WHEN (afk_role(NEW.altitude, NEW.mode)
    AND (OLD.presence_last_turn IS DISTINCT FROM NEW.presence_last_turn OR OLD.cli_session_id IS DISTINCT FROM NEW.cli_session_id))
  EXECUTE FUNCTION role_standings_turn();
-- On the partitioned table, so every partition made later has it too.
CREATE TRIGGER role_standings_event AFTER INSERT ON session_events
  FOR EACH ROW WHEN (NEW.type IN ('rest', 'user_input', 'question_answered', 'sitting_answered')
    OR (NEW.type = 'session_ended' AND NEW.payload ->> 'by' = 'you'))
  EXECUTE FUNCTION role_standings_event();
-- A role session born from here on gets its exploration_latest row too.
DROP TRIGGER exploration_latest_born ON sessions;
CREATE TRIGGER exploration_latest_born AFTER INSERT ON sessions
  FOR EACH ROW WHEN (afk_explores(NEW.altitude, NEW.mode) OR afk_role(NEW.altitude, NEW.mode))
  EXECUTE FUNCTION exploration_latest_born();
SELECT role_kept_fill();
