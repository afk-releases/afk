#!/bin/sh
# The test files a change adds or edits, run again with the clock moved
# (AFK-8074), in a zone on each side of UTC (AFK-8880):
#
#   pnpm test:moved-clock <file>... [<vitest argument>...]
#
# Each run moves `Date` 3 days 11 h 23 min ahead at real speed
# (AFK_CLOCK_SHIFT_MS, which vitest.config.mts reads to load
# src/test-moved-clock.ts) and retries nothing. The first runs at
# Pacific/Chatham, UTC+13:45, the second at Pacific/Honolulu, UTC-10:00: a
# test that asserts the day a fixed UTC instant falls on in UTC fails in one
# or the other, east where the instant is late in UTC's day and west where it
# is early, and no one zone finds both. Both run, whatever the first does,
# and the last line names each zone that failed. It exits 1 where either
# failed.
#
# pnpm runs it with node_modules/.bin on PATH, so `vitest` is the repo's own.
set -u

SHIFT_MS=300180000
failed=""
for zone in Pacific/Chatham Pacific/Honolulu; do
  echo "[afk] test:moved-clock: $zone, the clock ${SHIFT_MS} ms ahead"
  TZ=$zone AFK_CLOCK_SHIFT_MS=$SHIFT_MS vitest run --retry=0 "$@" || failed="$failed $zone"
done

if [ -n "$failed" ]; then
  echo "[afk] test:moved-clock: failed in$failed"
  exit 1
fi
echo "[afk] test:moved-clock: passed in Pacific/Chatham and Pacific/Honolulu"
