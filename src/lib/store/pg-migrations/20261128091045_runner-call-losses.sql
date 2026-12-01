-- AFK-11490. A tool call is noted under its call id as it starts, before it
-- runs: `holder` names the hub's server process running it, and `lost` counts
-- the servers that lost it mid-run without handing it over (a lost lease, an
-- exit or a crash), which a later start reads from a holder that isn't its
-- own. A start after two losses answers the call failed rather than run it on
-- a third server (`RunnerLink.mcp`). A server stopping by SIGTERM hands its
-- calls over (`holder` back to null), so a delivery's roll counts nothing.
--
-- Expanding: `result` drops its NOT NULL, and a row noted at a start holds no
-- result until the call ends. The release before reads `result` alone and
-- takes a null as no kept result (`runnerCallResult`), writes `result` on
-- every insert and upsert, and neither reads nor writes the new columns. The
-- hourly prune by `created_at` is unchanged.
ALTER TABLE runner_calls ALTER COLUMN result DROP NOT NULL;
ALTER TABLE runner_calls ADD COLUMN holder text;
ALTER TABLE runner_calls ADD COLUMN lost integer NOT NULL DEFAULT 0;
