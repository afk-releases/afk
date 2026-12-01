-- When the cell gateway last read each account's window off a model
-- response's own headers (AFK-6151). While it has read one in the last hour,
-- the gateway alone speaks for that window: a reading a session's pod posts
-- through the runner's outbox is dropped, since the pod's own code holds the
-- runner's token and could post a low one. Null where no gateway has read it,
-- as for a Mac's sessions, whose readings stand.
ALTER TABLE limit_last_reads ADD COLUMN gateway_at timestamptz;
