-- AFK-8556: an account a person removed. Its row stays, since the pools'
-- past, the meter, the spend ledger, pinned todos and the sessions that ran
-- on it name it by id, and Spend keeps naming it beside the spend it had.
-- Stamped here, it leaves every list that offers an account for new work,
-- and its credential is gone. NULL on every row before this step: no
-- account was ever removed. Expand-only: the release before neither reads
-- nor writes it, and lists a removed account as it lists any other.
ALTER TABLE accounts ADD COLUMN removed_at timestamptz(3);
