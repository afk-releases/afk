-- AFK-4458. Why the ready sweep started what it started: one row for each
-- fresh Do the sweep starts, written in the tick that starts it. A
-- placement keeps only its last move and the hub's log goes with its
-- leader, so this is what a day's starts are held against Plan's order by.
-- `item`, `pulled_by`, `ahead` and `passed` are the order as the tick read
-- it (`sweep-starts.ts`), and `first` and `why` the verdict worked out then.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE sweep_starts (
  id             text PRIMARY KEY,
  todo_id        text NOT NULL,
  ref            text NOT NULL,
  product_id     text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  session_id     text,
  at             timestamptz(3) NOT NULL,
  release        text,
  lane           text NOT NULL CHECK (lane IN ('incident', 'item', 'upkeep')),
  item           jsonb NOT NULL,
  pulled_by      jsonb,
  place          integer NOT NULL,
  product_place  integer NOT NULL,
  ahead          jsonb NOT NULL,
  passed         jsonb NOT NULL,
  upkeep         jsonb NOT NULL,
  first          boolean NOT NULL,
  why            text
);
CREATE INDEX idx_sweep_starts_at ON sweep_starts (at);
CREATE INDEX idx_sweep_starts_todo ON sweep_starts (todo_id);
