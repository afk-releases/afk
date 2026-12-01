-- AFK-3897. Whether a timed run's report marked its file times as whole
-- files, hooks included (afk's scripts/vitest-json-report.mts), rather than
-- vitest's own span from a file's first test to its last. The landing-speed
-- reading reads one kind per check in a window, the newest, and compares
-- two windows only where both read the same kind, so the switch from spans
-- to whole files never reads as every heavy beforeAll rising. False on rows
-- written before this step. Expanding: the release before neither reads it
-- nor writes it, and its rows take the default.
ALTER TABLE test_file_times ADD COLUMN whole boolean NOT NULL DEFAULT false;
