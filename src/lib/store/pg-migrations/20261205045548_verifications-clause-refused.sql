-- AFK-13126. A change Verify's round keeps the rules `record_verify` refused
-- a pass for, each `{ policy, heading }` as `ClauseRule` gives it, so a later
-- pass in the round carries a reason for each. Only a column the release
-- before neither reads nor writes is added: its default fills every row it
-- inserts, and no row is backfilled.
ALTER TABLE verifications ADD COLUMN clause_refused jsonb NOT NULL DEFAULT '[]'::jsonb;
