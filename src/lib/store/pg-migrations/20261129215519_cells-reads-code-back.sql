-- AFK-11666: whether a cell's agent runs a click op's code-back run (one
-- whose sign-in hands a code back, Google's): it mounts the run's own code
-- Secret and writes the approver's code into it (click-op-run-code), as its
-- last hello said. Its hello writes it every time, so an agent that predates
-- it reads as no, and the hub starts no code-back run there. NULL on a row no
-- hello has written since. Expand-only: the release before neither reads nor
-- writes it.
ALTER TABLE cells ADD COLUMN reads_code_back boolean;
