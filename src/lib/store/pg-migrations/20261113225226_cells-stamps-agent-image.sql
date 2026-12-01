-- AFK-4677: whether a cell's agent stamps a release's chart with the agent's
-- own image, afk/agent, as its last hello said. Its hello writes it every
-- time, so an agent that predates it (or one rolled back) reads as no, and
-- the hub asks it no stamp: the chart it packages runs the agent from its
-- bundle. NULL on a row no hello has written since. Expand-only: the release
-- before neither reads nor writes it.
ALTER TABLE cells ADD COLUMN stamps_agent_image boolean;
