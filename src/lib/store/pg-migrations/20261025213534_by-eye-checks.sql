-- AFK-1953. A by-eye check is an Inbox item of its own: one row per check
-- the UX manager puts to the Inbox from its list of what is not yet verified
-- by eye, keyed by its name for the list item. At most one waits per item,
-- and a settled one stays as the record of what that answer found, so the
-- next check of the same item shows it under *Before*.
CREATE TABLE by_eye_checks (
  id                     text PRIMARY KEY,
  product_id             text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  item                   text NOT NULL,
  title                  text NOT NULL,
  question               text NOT NULL,
  bring                  jsonb NOT NULL DEFAULT '[]'::jsonb,
  steps                  jsonb NOT NULL DEFAULT '[]'::jsonb,
  picture                text,
  surface_ref            text,
  line                   text,
  environment            text NOT NULL,
  set_up_asked_at        timestamptz(3),
  set_up_at              timestamptz(3),
  set_up_note            text,
  outcome                text CHECK (outcome IN ('accepted', 'redirected', 'withdrawn')),
  note                   text,
  settled_at             timestamptz(3),
  settled_by_person_id   text,
  settled_by_person_name text,
  session_id             text,
  created_at             timestamptz(3) NOT NULL
);
-- An item is matched ignoring case; the store trims it and drops a closing stop.
CREATE UNIQUE INDEX by_eye_checks_waiting ON by_eye_checks (product_id, lower(item)) WHERE outcome IS NULL;
CREATE INDEX by_eye_checks_product ON by_eye_checks (product_id, created_at);

-- The daily by-eye sweep's last run on each product: what "since its last
-- run" is read against.
CREATE TABLE by_eye_sweeps (
  product_id text PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  swept_at   timestamptz(3) NOT NULL
);
