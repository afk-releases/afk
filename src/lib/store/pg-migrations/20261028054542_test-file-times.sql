-- AFK-2361. Each test file's time in a check run, read from the check's
-- declared report (AFK-3086) by the lander after the check ends, since
-- check_runs.output keeps only the tail. One row per run, its files as one
-- JSON object of path to whole milliseconds, so afk's suite of about 730
-- files adds a row a run rather than 730. It goes with its run, and the
-- landing-speed reading deletes rows past 35 days, which covers every window
-- it compares. Expanding: the release before neither reads nor writes it.
CREATE TABLE test_file_times (
  check_run_id text PRIMARY KEY REFERENCES check_runs(id) ON DELETE CASCADE,
  files jsonb NOT NULL,
  recorded_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_test_file_times_recorded ON test_file_times (recorded_at);
