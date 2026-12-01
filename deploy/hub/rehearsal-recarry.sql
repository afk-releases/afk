-- The rehearsal Do's CLI id put back on a rehearsal copy of the board
-- (AFK-1939), after a revive without its transcript made the copy's server
-- forget it (forgetSessionCliId, AFK-2212). With the id back, the transcript
-- carry (scripts/carry-transcripts.mts) can keep the session's transcript,
-- and its next Start resumes the conversation it rested in.
--
-- Run only by deploy/hub/rehearsal-recarry.sh, which passes the psql
-- variables :'session' and :'cli'. It prints only psql's row counts.
--
-- It refuses, and changes nothing, unless the copy holds that session with no
-- CLI id or with exactly that one, so a re-run after a failed carry goes
-- through. Each refusal's text reads the table, so Postgres can't fold its
-- cast into a constant and raise it when the CASE is false.
BEGIN;

SELECT CASE WHEN (SELECT count(*) FROM sessions WHERE id = :'session' AND (cli_session_id IS NULL OR cli_session_id = :'cli')) <> 1
  THEN ('refused: the copy holds ' || (SELECT count(*) FROM sessions WHERE id = :'session') || ' rows for that session, none of them with no CLI id or this one')::int END;

UPDATE sessions SET cli_session_id = :'cli' WHERE id = :'session' AND cli_session_id IS NULL;

COMMIT;

-- A write from psql sends no NOTIFY, and the server reads sessions through
-- its cache: without this nudge it still reads the id as NULL, and a Start
-- begins a fresh conversation.
SELECT pg_notify('afk_write', '{"from":"AFK-1939","tables":["sessions"]}');

SELECT count(*) AS revivable FROM sessions WHERE id = :'session' AND cli_session_id = :'cli';
