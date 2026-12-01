-- Each of a cell's BuildKits' disks, as its agent last read them when a
-- build took its turn (AFK-6222), kept as JSON beside its Zot's
-- (registry_disk), null until one is said. The `cell_disk` alert source
-- turns each into a group of its own, as it does the Zot's.
ALTER TABLE cells ADD COLUMN buildkit_disks text;
