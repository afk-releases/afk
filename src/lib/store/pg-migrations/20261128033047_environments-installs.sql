-- AFK-11168. What each deploy of an environment asked its cell to install,
-- as JSON text: a list of {deploy, sha, release, images}, the last install
-- that returned and each asked since. A deploy adds its set before it asks
-- the cell to install, and replaces the older sets once the install returns,
-- so a failed, interrupted or superseded redeploy leaves what the pods may
-- still run named, and the cell's Zot keeps it. NULL until a deploy adds one;
-- the release before neither reads nor writes it.
ALTER TABLE environments ADD COLUMN installs text;
