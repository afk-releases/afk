-- AFK-4129 (part D of AFK-4105's plan): a check declaring `shards: N` runs
-- as N copies side by side in a cell, each a run of its own under the
-- check's own name. `shard` is which copy (1 to N) and `shards` is N, both
-- null on a run of an unsharded check, so every reader by name keeps the
-- check whole, and the landing pane, the checking: line and Metrics read a
-- landing's shards as one check. The release before writes neither, so its
-- runs read as unsharded, as they were.
ALTER TABLE check_runs ADD COLUMN shard integer;
ALTER TABLE check_runs ADD COLUMN shards integer;
