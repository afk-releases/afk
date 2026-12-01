-- AFK-7264. A todo may name the account its Do runs on, outside every pool:
-- a Do on it, and each revive of that Do, skips the pool pick and runs on
-- this account or waits for it, never falling back to a pool. Null, as every
-- todo reads before this step, is the pool as before.
--
-- No foreign key: a pin whose account has gone holds its Do with a line
-- (`todo-account.ts`) rather than falling back, which ON DELETE SET NULL
-- would do, and the account's own delete stays as it is.
ALTER TABLE todos ADD COLUMN account_id text;
