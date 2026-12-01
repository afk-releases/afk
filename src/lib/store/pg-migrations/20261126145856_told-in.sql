-- AFK-10649. What names the words a tell went in, so heard is the engine's
-- own word that they joined its conversation, never a comparison of stored
-- times.
--
-- `told_in` on a held, sitting or saved row is the `uuid` of the user
-- message that carried it, where the session's runner said at its hello that
-- it reports what its engine takes (`takes`), or the `tool_use_id` of the
-- `ask_questions` call whose result carried it. It is heard once that
-- session stores the runner's `afk_taken` naming that uuid, or the CLI's
-- `tool_result` for that call, not as an error. `call_tells.tool_use_id` is
-- the same for what a holder answered or forwarded into a call.
--
-- Nothing is backfilled. A row with no `told_in` or `tool_use_id`, told
-- before this step, while both releases run, or to a runner from before it,
-- is read as the release before read it: heard at the session's next
-- `requesting` after the tell. The release before reads and writes none of
-- what this adds.
ALTER TABLE deferred_questions ADD COLUMN told_in text;
ALTER TABLE do_messages ADD COLUMN told_in text;
ALTER TABLE call_tells ADD COLUMN tool_use_id text;
