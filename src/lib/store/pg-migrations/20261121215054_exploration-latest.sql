-- AFK-8839. What a row on Explorations' list shows of an exploration's
-- events, kept: its newest event, its newest wake and its newest routed
-- question or review (`explorationWakes`), on one narrow row an exploration
-- in exploration_latest, and its first prompt, written once, in
-- exploration_prompts. A look then reads the page's rows by id, where it
-- sought three or four times into session_events for each.
--
-- Not on exploration_standings, which `/api/status` and `/api/overview` read
-- whole for the rail's count, so it keeps only what `explorationPlace` reads.
--
-- Written by triggers, as exploration_standings is, so no writer skips them:
-- a row at the session's insert, and from every event its newest by seq, so
-- events committed out of seq order leave the newest; a prompt from the first
-- `user_input` by seq. Of a payload they take only the keys
-- `explorationWakeOf` reads, as text where JSON holds a string and nothing
-- otherwise, so nothing in them can raise, and an event of a session with no
-- row (a Do's, a role's) updates nothing.
--
-- A prompt is a session event's words, so the record's retention sweep
-- deletes a kept prompt with the month of events it came from
-- (`dropEventMonth` in retention.ts), by `at`.
-- contracts: 20261121215054 the triggers refuse no write the release before makes and write only exploration_latest and exploration_prompts, which it neither reads nor writes
CREATE TABLE exploration_latest (
  session_id        text PRIMARY KEY,
  -- The newest event of any type.
  last_seq          bigint,
  last_at           timestamptz,
  -- The newest of `WAKE_EVENTS` (domain/activity.ts).
  wake_type         text,
  wake_seq          bigint,
  wake_at           timestamptz,
  wake_todo         text,
  wake_loose_end    boolean,
  wake_delivered    text,
  wake_from         text,
  -- The newest routed question or review.
  routed_type       text,
  routed_seq        bigint,
  routed_at         timestamptz,
  routed_todo       text,
  routed_loose_end  boolean,
  routed_delivered  text
);

CREATE TABLE exploration_prompts (
  session_id  text PRIMARY KEY,
  seq         bigint NOT NULL,
  at          timestamptz NOT NULL,
  prompt      text
);

CREATE FUNCTION exploration_latest_born() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO exploration_latest (session_id) VALUES (NEW.id) ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

CREATE FUNCTION exploration_latest_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE exploration_latest
     SET last_seq = NEW.seq, last_at = NEW.created_at
   WHERE session_id = NEW.session_id AND (last_seq IS NULL OR last_seq < NEW.seq);
  IF NEW.type IN ('user_input', 'questions_routed', 'work_review', 'turn_woken', 'peer_message_revived', 'peer_message_relayed') THEN
    UPDATE exploration_latest
       SET wake_type = NEW.type, wake_seq = NEW.seq, wake_at = NEW.created_at,
           wake_todo = CASE WHEN json_typeof(NEW.payload -> 'todo') = 'string' THEN NEW.payload ->> 'todo' END,
           wake_loose_end = json_typeof(NEW.payload -> 'looseEnd') = 'boolean' AND NEW.payload ->> 'looseEnd' = 'true',
           wake_delivered = CASE WHEN json_typeof(NEW.payload -> 'delivered') = 'string' THEN NEW.payload ->> 'delivered' END,
           wake_from = CASE WHEN json_typeof(NEW.payload -> 'from') = 'string' THEN NEW.payload ->> 'from' END
     WHERE session_id = NEW.session_id AND (wake_seq IS NULL OR wake_seq < NEW.seq);
  END IF;
  IF NEW.type IN ('questions_routed', 'work_review') THEN
    UPDATE exploration_latest
       SET routed_type = NEW.type, routed_seq = NEW.seq, routed_at = NEW.created_at,
           routed_todo = CASE WHEN json_typeof(NEW.payload -> 'todo') = 'string' THEN NEW.payload ->> 'todo' END,
           routed_loose_end = json_typeof(NEW.payload -> 'looseEnd') = 'boolean' AND NEW.payload ->> 'looseEnd' = 'true',
           routed_delivered = CASE WHEN json_typeof(NEW.payload -> 'delivered') = 'string' THEN NEW.payload ->> 'delivered' END
     WHERE session_id = NEW.session_id AND (routed_seq IS NULL OR routed_seq < NEW.seq);
  END IF;
  IF NEW.type = 'user_input' THEN
    INSERT INTO exploration_prompts (session_id, seq, at, prompt)
    SELECT NEW.session_id, NEW.seq, NEW.created_at,
           CASE WHEN json_typeof(NEW.payload -> 'text') = 'string' THEN NEW.payload ->> 'text' END
     WHERE EXISTS (SELECT 1 FROM exploration_latest WHERE session_id = NEW.session_id)
    ON CONFLICT (session_id) DO UPDATE SET seq = EXCLUDED.seq, at = EXCLUDED.at, prompt = EXCLUDED.prompt
     WHERE exploration_prompts.seq > EXCLUDED.seq;
  END IF;
  RETURN NULL;
END
$$;

-- Every exploration as its events stand, each seek from its session's birth
-- on, so the event months before it are pruned. Run before the keys and the
-- triggers, each of which holds writes to sessions or the events' table
-- until the step commits, so the cold read holds neither; and again once
-- they hold both, warm, for what the release before wrote in between.
CREATE FUNCTION exploration_latest_fill() RETURNS void LANGUAGE sql AS $$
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
    FROM sessions s
    LEFT JOIN LATERAL (SELECT seq, created_at FROM session_events
                        WHERE session_id = s.id AND created_at >= s.created_at - interval '1 day' ORDER BY seq DESC LIMIT 1) l ON true
    LEFT JOIN LATERAL (SELECT type, seq, created_at, payload FROM session_events
                        WHERE session_id = s.id AND created_at >= s.created_at - interval '1 day'
                          AND type IN ('user_input', 'questions_routed', 'work_review', 'turn_woken', 'peer_message_revived', 'peer_message_relayed')
                        ORDER BY seq DESC LIMIT 1) w ON true
    LEFT JOIN LATERAL (SELECT type, seq, created_at, payload FROM session_events
                        WHERE session_id = s.id AND created_at >= s.created_at - interval '1 day'
                          AND type IN ('questions_routed', 'work_review')
                        ORDER BY seq DESC LIMIT 1) r ON true
   WHERE afk_explores(s.altitude, s.mode)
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
    FROM sessions s
    CROSS JOIN LATERAL (SELECT seq, created_at, payload FROM session_events
                         WHERE session_id = s.id AND type = 'user_input' AND created_at >= s.created_at - interval '1 day'
                         ORDER BY seq LIMIT 1) f
   WHERE afk_explores(s.altitude, s.mode)
  ON CONFLICT (session_id) DO UPDATE SET seq = EXCLUDED.seq, at = EXCLUDED.at, prompt = EXCLUDED.prompt;
$$;

SELECT exploration_latest_fill();
-- NOT VALID: a session the release before deleted since the cold fill leaves
-- a row no read reaches, where checking the rows would fail the step.
ALTER TABLE exploration_latest ADD FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE NOT VALID;
ALTER TABLE exploration_prompts ADD FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE NOT VALID;
CREATE TRIGGER exploration_latest_born AFTER INSERT ON sessions
  FOR EACH ROW WHEN (afk_explores(NEW.altitude, NEW.mode)) EXECUTE FUNCTION exploration_latest_born();
-- On the partitioned table, so every partition made later has it too, and
-- on every event, since the newest event is any type.
CREATE TRIGGER exploration_latest_event AFTER INSERT ON session_events
  FOR EACH ROW EXECUTE FUNCTION exploration_latest_event();
SELECT exploration_latest_fill();
