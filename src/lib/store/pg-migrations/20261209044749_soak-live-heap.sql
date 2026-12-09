-- What a hub server holds and can't give back (AFK-13490): the old
-- generation after a mark-compact, V8's `external` (every Buffer and
-- ArrayBuffer) and its native memory (RSS less V8's committed heap), each
-- its lowest over ten minutes, in bytes, beside the working set on its
-- readings; and, as a staging place's load run reported them, the same
-- three in MiB on its soak events. The soak's memory line judges the heap
-- and `external` where both runs gave them, and shows native unjudged.
-- Expanding: columns the release before neither reads nor writes, null on
-- its rows, which the readers take as unsaid.
ALTER TABLE server_readings
  ADD COLUMN live_heap_bytes bigint,
  ADD COLUMN native_bytes bigint,
  ADD COLUMN external_bytes bigint;
ALTER TABLE soak_events
  ADD COLUMN heap_mib integer,
  ADD COLUMN native_mib integer,
  ADD COLUMN external_mib integer;
