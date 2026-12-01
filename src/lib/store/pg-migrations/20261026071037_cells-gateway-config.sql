-- AFK-1815. A cell's gateway shares one ConfigMap, capped at 1 MiB, and
-- Dev Squad's outgrew it unseen (AFK-1707). Its agent now says at each hello
-- how big that ConfigMap last rendered, and the hub keeps it here, as JSON
-- (bytes, largest file, its bytes, when), for the Cells card. Expanding: the
-- release before neither reads nor writes it.
ALTER TABLE cells ADD COLUMN gateway_config text;
