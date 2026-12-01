-- No product keeps an integration (AFK-10070): the hub's environments clock
-- takes down every integration row standing, unless its `holder` names who
-- lets it go. Those standing as this step runs are held for AFK-10395, which
-- takes them down once nothing leans on them (a fenced copy's build, the
-- vulnerability monitor's scan of a main with no delivery target). Data
-- only, on a column that already exists: a release before this one reads a
-- holder on an integration row as nothing.
UPDATE environments SET holder = 'todo:AFK-10395' WHERE name = 'integration' AND holder IS NULL;
