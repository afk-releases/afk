-- AFK-3328. How many tests each timed run ran, read from the same report
-- as its files' times (AFK-2361), so the landing-speed reading can set the
-- suite's test count against its time. Null on rows written before this
-- step and on a report that named no test. Expanding: the release before
-- neither reads nor writes it.
ALTER TABLE test_file_times ADD COLUMN tests int;
