-- AFK-8933. The sessions not yet ended that were spawned on each account,
-- which Settings' account list (`accountUses`), an account's removal
-- (`markAccountRemoved`) and the gateway orders' poll
-- (`liveSpawnAccountsByClient`) read, seek a partial index of those few
-- rows rather than scanning every session the board has kept. It is built
-- `CONCURRENTLY` outside any transaction (`liveSpawnAccountIndex`,
-- registered in STEP_CODE), so no write to `sessions` waits on the build.
-- Nothing else, and nothing the release before reads or writes changes.
SELECT 1;
