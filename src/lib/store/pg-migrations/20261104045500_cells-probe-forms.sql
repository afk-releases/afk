-- AFK-4639: whether a cell's agent runs the probe forms beyond a bare GET
-- (a HEAD or GET with a status, a gRPC health check, a TCP connect), as its
-- last hello said. Its hello writes it every time, so an agent that predates
-- it (or one rolled back) reads as no, and the hub asks it only the GETs.
-- NULL on a row no hello has written since. Expand-only: the release before
-- neither reads nor writes it.
ALTER TABLE cells ADD COLUMN probe_forms boolean;
