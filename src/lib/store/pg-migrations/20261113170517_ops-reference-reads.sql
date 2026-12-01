-- AFK-6984. The Security lead's read of the Ops reference: afk wakes a
-- product's Security lead at most once a day when the ops manager has
-- written a version of its Ops reference past the last one a wake carried.
-- One row per product: the reference read, the version the last wake
-- carried up to (`read_version`), the version before the first it carried
-- (`from_version`), and when that wake went. `read_reference_changes` hands
-- the lead the versions after `from_version` up to `read_version`.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE ops_reference_reads (
  product_id    text PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  document_id   text NOT NULL,
  from_version  integer NOT NULL,
  read_version  integer NOT NULL,
  woken_at      timestamptz(3) NOT NULL
);
