-- A journey's replays in rounds on a chain's staging place (AFK-5510, part 4
-- of AFK-5244's plan). A round replays every complete journey the candidate
-- declares against the staging target's place, one attempt at a time:
-- `target` names that staging target, `round` counts the candidate's rounds
-- from 1, and `attempt` counts one journey's tries within a round from 1, so
-- a round's order never rests on a time (Verification standard 2.38). A
-- replay against a copy, as before, leaves all three null. `lost` marks an
-- attempt the infrastructure lost rather than the journey failed: it is
-- written `failed`, so a release before this one reads it as a failure and
-- never as a pass. `told_at` stamps the ops manager told of a round three
-- lost attempts of one journey held (`staging-rounds.ts`), cleared where the
-- words never reached a session's first turn.
-- Expanding: new nullable columns, and one with a default, that the release
-- before neither reads nor writes.
ALTER TABLE journey_replays
  ADD COLUMN target   text,
  ADD COLUMN round    integer,
  ADD COLUMN attempt  integer,
  ADD COLUMN lost     boolean NOT NULL DEFAULT false,
  ADD COLUMN told_at  timestamptz(3);
-- A round's rows by their place and commit, as its judgement reads them. The
-- claim that writes an attempt (`claimRoundReplay`) is one transaction that
-- finds it unwritten first; a unique key here would read as a contraction.
CREATE INDEX idx_journey_replays_rounds ON journey_replays (target, sha) WHERE target IS NOT NULL;
