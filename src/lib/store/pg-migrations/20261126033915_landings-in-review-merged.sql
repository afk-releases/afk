-- A landing through a pull request on the client's GitHub (AFK-10411):
-- `in_review` while its pull request is open there, still in flight but out
-- of the repo's queue, and `merged` where a merge put on main something
-- other than what afk checked. Only widens the states allowed: the release
-- before writes neither, and reads an unknown state as ended.
ALTER TABLE landings DROP CONSTRAINT landings_state_check;
ALTER TABLE landings ADD CONSTRAINT landings_state_check
  CHECK (state IN ('queued', 'running', 'in_review', 'landed', 'opened', 'nothing', 'conflict', 'failed', 'interrupted', 'held', 'declined', 'merged'));
