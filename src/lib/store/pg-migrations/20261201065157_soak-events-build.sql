-- A staging place's build of its own release in its cell, under the cell
-- agent the version brought, as a load run reported it (AFK-12618): its
-- state (`passed`, `failed`, `running` or `unrun`), the memory limit of the
-- agent it built under in bytes, and the agent's peak across it in MiB; null
-- where the run printed no build. The soak's build line reads them.
-- Expanding: columns the release before neither reads nor writes. No CHECK,
-- which would hold the rows already there to a rule they never met: the
-- reader takes any other word as none (`soak-events.ts`).
ALTER TABLE soak_events
  ADD COLUMN build text,
  ADD COLUMN build_limit_bytes bigint,
  ADD COLUMN build_peak_mib integer;
