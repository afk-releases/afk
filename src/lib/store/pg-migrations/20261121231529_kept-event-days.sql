-- AFK-8736. The finished days of Overview's minute and Metrics' session
-- events, kept: each Do end and each Do event type a day to a row, as
-- `keptWeekly` parts them, so a new process reads a finished day from here
-- rather than from session_events. On the board a day's `status` rows lie
-- about one to a heap page, so the six weeks every new leader read at boot
-- were some 185,000 pages, about six minutes of afk-pg's disk cold.
--
-- A row is final: a finished day's events don't change, since an event's
-- `created_at` is its insert's and only stream deltas are ever deleted. So a
-- row is written once, a minute or more after its day ended, and never
-- rewritten; `read_by`, a hash of the statement that read it, keys it too,
-- so a changed statement reads its days afresh and never serves rows of an
-- older shape. A row carries nothing that can change after its day: no
-- session's status now, and no todo's product, which a read joins.
--
-- `rows` holds words from events (a question card's first question, a rest's
-- line), so the record retention pass that drops a month of session_events
-- deletes the rows of the days before its end (rule 2.51).
--
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE kept_event_days (
  name       text NOT NULL,
  day        timestamptz NOT NULL,
  day_end    timestamptz NOT NULL,
  read_by    text NOT NULL,
  rows       json NOT NULL,
  stored_at  timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (name, day, day_end, read_by)
);
CREATE INDEX idx_kept_event_days_day ON kept_event_days (day);
