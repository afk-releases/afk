-- AFK-2434 (P9 of AFK-2399's plan): the architect proposes splits and merges.
-- A proposal names who sent it: the product manager's, as every one before,
-- or the architect's, which carries no design of its own (only its
-- Architecture change, drawn before and after) and the figures the platform
-- read for it, as JSON. `from_job` is 'product_manager' or 'architect', and only
-- the architect's has no design: the store's callers hold both (`createProposal`
-- and `propose_shape`), since a new CHECK on this table would refuse a release
-- that predates it (Verification standard 2.3).
ALTER TABLE proposals ADD COLUMN from_job text NOT NULL DEFAULT 'product_manager';
ALTER TABLE proposals ADD COLUMN figures text;
ALTER TABLE proposals ALTER COLUMN design_id DROP NOT NULL;

-- The architect's lane and pair readings on a product: the last verdict of
-- each (JSON), when it was read, and the key of what was last told to the
-- role with when, so a finding is told once and again only once it is new
-- (Verification standard 2.17): a lane spell back within a day keeps its
-- stamp, and a merge pair is told once until its share falls back.
ALTER TABLE architect_state ADD COLUMN lane text;
ALTER TABLE architect_state ADD COLUMN lane_read_at timestamptz(3);
ALTER TABLE architect_state ADD COLUMN lane_told_key text;
ALTER TABLE architect_state ADD COLUMN lane_told_at timestamptz(3);
ALTER TABLE architect_state ADD COLUMN pairs text;
ALTER TABLE architect_state ADD COLUMN pairs_told text;
