-- AFK-7507: whether sessions reach afk's tools as a shell command, `afk-tool`,
-- in place of the harness MCP server. On an account it moves every session
-- that starts on it; on a todo, only that todo's Dos. Both are off by
-- default and set only by an Admin at All clients, so every row reads false,
-- as MCP did before this step.
--
-- On a session it is the way its first spawn took, recorded then and read
-- by every revive, so a change at either level reaches the next session
-- started and never one already running. NULL is a session no spawn has
-- recorded, which a revive reads as MCP, the way every session before this
-- step started. Expand-only: the release before neither reads nor writes
-- any of the three.
ALTER TABLE accounts ADD COLUMN tools_by_command boolean NOT NULL DEFAULT false;
ALTER TABLE todos ADD COLUMN tools_by_command boolean NOT NULL DEFAULT false;
ALTER TABLE sessions ADD COLUMN tools_by_command boolean;
