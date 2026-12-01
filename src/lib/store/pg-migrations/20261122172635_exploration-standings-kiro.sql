-- AFK-9143. Whether an exploration's handle is a Kiro conversation's, kept
-- on its exploration_standings row: kiro-cli names a session `sess_<uuid>`,
-- Claude Code a bare uuid (`KEPT_CLI_SESSION` in cells/transcripts.ts). The
-- hub keeps a Kiro conversation itself (`kiro-store.ts`), so no age cuts it
-- (`explorationResumability`), and a look reads which it is from the kept
-- row as it reads the handle, seeking no sessions page.
--
-- The release before reads the row by its columns and never names this one,
-- and inserts with the default. The turn trigger now fires on any change of
-- the handle, not only to or from none, so a Claude Code handle replaced by
-- a Kiro one moves the flag; nothing in it can raise.
-- contracts: 20261122172635 the redefined triggers refuse no write the release before makes and write only exploration_standings, whose new column it never reads
ALTER TABLE exploration_standings ADD COLUMN kiro boolean NOT NULL DEFAULT false;

UPDATE exploration_standings k SET kiro = true
  FROM sessions s
 WHERE s.id = k.session_id AND left(s.cli_session_id, 5) = 'sess_';

CREATE OR REPLACE FUNCTION exploration_standings_born() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO exploration_standings (session_id, created_at, altitude, attach_id, presence_last_turn, handle, kiro)
  VALUES (NEW.id, NEW.created_at, NEW.altitude, NEW.attach_id, NEW.presence_last_turn, NEW.cli_session_id IS NOT NULL,
          COALESCE(left(NEW.cli_session_id, 5) = 'sess_', false))
  ON CONFLICT (session_id) DO NOTHING;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION exploration_standings_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE exploration_standings
     SET presence_last_turn = NEW.presence_last_turn, handle = NEW.cli_session_id IS NOT NULL,
         kiro = COALESCE(left(NEW.cli_session_id, 5) = 'sess_', false)
   WHERE session_id = NEW.id;
  RETURN NULL;
END
$$;

-- After the cold fill above, as a trigger on a table the release before
-- writes takes that table's lock until the step commits.
DROP TRIGGER exploration_standings_turn ON sessions;
CREATE TRIGGER exploration_standings_turn AFTER UPDATE OF presence_last_turn, cli_session_id ON sessions
  FOR EACH ROW WHEN (afk_explores(NEW.altitude, NEW.mode)
    AND (OLD.presence_last_turn IS DISTINCT FROM NEW.presence_last_turn OR OLD.cli_session_id IS DISTINCT FROM NEW.cli_session_id))
  EXECUTE FUNCTION exploration_standings_turn();

-- What the release before changed in between, warm now the trigger holds sessions.
UPDATE exploration_standings k SET kiro = COALESCE(left(s.cli_session_id, 5) = 'sess_', false)
  FROM sessions s
 WHERE s.id = k.session_id AND k.kiro IS DISTINCT FROM COALESCE(left(s.cli_session_id, 5) = 'sess_', false);
