-- AFK-6912. A stall's line says what V8's collections took inside it, and
-- so does what is kept of it: an hour's tally sums the collections inside
-- its stalls beside the time they held, and a long stall's spell keeps what
-- collections took of its last. Nullable, with no default to rewrite:
-- the release before writes neither column and reads neither.
ALTER TABLE stall_readings ADD COLUMN gc_ms bigint;
ALTER TABLE stall_spells ADD COLUMN last_gc_ms integer;
