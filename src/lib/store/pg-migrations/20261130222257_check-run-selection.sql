-- What a check run said it ran (AFK-11880), from the line any product's
-- check may print before it runs anything: `[afk] selected: N of M test
-- files` keeps N in `selected_files` and M in `all_files`, and `[afk] whole:
-- M test files, ‹why›` keeps M alone. A run that printed neither keeps both
-- null. The readings tell a selected run from a whole one by
-- `selected_files`, so a file a selected run didn't time never reads as gone.
--
-- Expanding: the release before reads and writes neither column.
ALTER TABLE check_runs ADD COLUMN selected_files integer;
ALTER TABLE check_runs ADD COLUMN all_files integer;
