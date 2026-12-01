-- AFK-10222: whether a cell's agent honours a closed gateway variant, one
-- that meets no base-list host (a click op's driver's, AFK-10220), as its
-- last hello said. Its hello writes it every time, so an agent that predates
-- it reads as no, and the hub starts no driver for a real platform there.
-- NULL on a row no hello has written since. Expand-only: the release before
-- neither reads nor writes it.
ALTER TABLE cells ADD COLUMN closes_variants boolean;
