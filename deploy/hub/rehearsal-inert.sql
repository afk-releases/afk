-- A rehearsal copy of the board made inert (AFK-1939), before its server
-- boots. The cutover's rehearsal restores the M5's real board onto a hub
-- (afk-pg recovered from its archive, OpenBao from its snapshot), so the copy
-- holds every real session, credential reference and delivery target. Booted
-- as it is, it would revive sessions a second time, wake roles, resume
-- deliveries and push to the git of record. This leaves one session able to
-- start: the rehearsal's own Do.
--
-- Run only by deploy/hub/rehearsal-inert.sh, which passes the psql variables
--   :'session'  the rehearsal Do's session id, the one session left revivable
--   :'todo'     its todo's id, the one todo left open
--   :'token'    the account file it spawns on, e.g.
--               /data/home/.afk/accounts/hub-fixture.token
-- and prints only psql's row counts. It reads no row's content.
--
-- One transaction: inert whole, or not at all.
BEGIN;

-- The Ops policy's inert copy, first.
UPDATE sessions SET cli_session_id = NULL WHERE id <> :'session' AND cli_session_id IS NOT NULL;
UPDATE sessions SET runner_token_hash = NULL, runner_pid = NULL, runner_port = NULL
  WHERE runner_token_hash IS NOT NULL OR runner_pid IS NOT NULL OR runner_port IS NOT NULL;
UPDATE todos SET creator_session_id = NULL WHERE creator_session_id IS NOT NULL;
UPDATE epics SET creator_session_id = NULL WHERE creator_session_id IS NOT NULL;
UPDATE products SET creator_session_id = NULL WHERE creator_session_id IS NOT NULL;
UPDATE accounts SET token_path = '/nonexistent/afk-rehearsal/' || id;
DELETE FROM push_subscriptions;
DELETE FROM alert_group_states;
DELETE FROM alert_sources;
UPDATE cells SET session_budget = 0;

-- Every session but the rehearsal Do's is over, so no boot sweep resumes one.
UPDATE sessions SET status = 'ended' WHERE id <> :'session' AND status <> 'ended';

-- No delivery: no target to deliver to, nothing to resume, nothing proposed.
UPDATE deliveries SET state = 'interrupted', finished_at = now()
  WHERE state NOT IN ('delivered', 'failed', 'interrupted', 'refused', 'superseded');
DELETE FROM delivery_proposals;
DELETE FROM delivery_chains;
DELETE FROM delivery_targets;
DELETE FROM environments;

-- No landing or docs export reaches a git of record.
-- A repo that requires a pull request must name a remote (product_repos'
-- check), so it stops requiring one: the copy opens none.
UPDATE product_repos SET remote_url = NULL, requires_pr = 0 WHERE remote_url IS NOT NULL OR requires_pr <> 0;

-- No role wakes, no Do is started but the rehearsal's, no SIEM export sends.
-- Every other open todo is closed on the copy, so the ready sweep, a needs
-- edge or a clock has nothing else to start, whatever a cell's budget says.
DELETE FROM product_roles;
DELETE FROM roadmap_rows;
-- A closed todo holds no await, ice or schedule (todos' checks).
UPDATE todos SET state = 'closed', outcome = 'wont_do', closed_at = now(), rest_at = NULL,
    awaits = NULL, iced_at = NULL, surfaces_on = NULL
  WHERE id <> :'todo' AND state <> 'closed';
DELETE FROM settings WHERE left(key, 12) = 'siem_export:';

-- The rehearsal Do spawns on the hub's own fixture account, the only pool.
INSERT INTO accounts (id, name, token_path, is_default, created_at, provider)
  VALUES ('afk-rehearsal', 'Rehearsal (hub-fixture)', :'token', 0, now(), 'anthropic');
UPDATE accounts SET is_default = CASE WHEN id = 'afk-rehearsal' THEN 1 ELSE 0 END;
DELETE FROM account_pool_members;
INSERT INTO account_pool_members (client_id, product_id, account_id, added_at)
  VALUES (NULL, NULL, 'afk-rehearsal', now());

-- Revives are held until the rehearsal's transcript carry clears them
-- (AFK-3342), as the switch's boot holds them where release.target changes:
-- the copy keeps the fixture hub's target, so it is marked here.
INSERT INTO settings (key, value)
  VALUES ('revive_hold', json_build_object('since', now(), 'why', 'a rehearsal''s restored copy (rehearsal-inert.sql)', 'pending', true, 'uncarried', json_build_array())::text)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value;

COMMIT;

-- What it left, as counts.
SELECT
  (SELECT count(*) FROM sessions WHERE status <> 'ended') AS live_sessions,
  (SELECT count(*) FROM sessions WHERE cli_session_id IS NOT NULL) AS revivable_sessions,
  (SELECT count(*) FROM sessions WHERE runner_token_hash IS NOT NULL) AS runner_tokens,
  (SELECT count(*) FROM delivery_targets) AS delivery_targets,
  (SELECT count(*) FROM product_repos WHERE remote_url IS NOT NULL) AS remotes,
  (SELECT count(*) FROM product_roles) AS roles,
  (SELECT count(*) FROM todos WHERE state <> 'closed') AS open_todos,
  (SELECT count(*) FROM account_pool_members) AS pool_members,
  (SELECT count(*) FROM settings WHERE key = 'revive_hold') AS revives_held;
