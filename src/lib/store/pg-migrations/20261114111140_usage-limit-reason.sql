-- Why a usage stamp holds an account, where it isn't the account's own
-- window or credits (AFK-7095): a Kiro seat whose organization locks steering
-- or skills in Kiro's cloud config is held an hour at a time, and the pick,
-- the queued line and the Inbox say that line rather than "out of usage".
-- Null for every stamp a window or a seat's credits make, as before.
-- Expanding: the release before neither reads nor writes it.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS usage_limit_reason text;
