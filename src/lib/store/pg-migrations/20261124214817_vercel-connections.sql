-- AFK-9817. A client's Vercel team is one of its connections, and a
-- product's Vercel targets are `deliver` uses of it. A Vercel connection's
-- kind is `deliver`, which the CHECK now allows beside code, tracker and
-- wiki. Each installation of afk's integration names the connection its
-- token moved into (`connection_id`), which the boot's move fills
-- (`connections/vercel-move.ts`); its delivery secret stays where it was
-- for the release before (AFK-10069 takes it away). A Vercel connection's
-- identity is `integration` (afk's Vercel integration's installation) or
-- `vercel` (a login Vercel names, whose token it is), one kind for each
-- issuer, which the identity CHECK now allows; it lists `key`, AFK-9811's
-- deploy key, too, whichever of the two steps lands first.
-- Expanding: the CHECKs only widen, a kind the release before doesn't know
-- reads there as a name alone, and a Vercel connection has no product,
-- so the release before's reads by product never meet one; it neither
-- reads nor writes `connection_id`.
ALTER TABLE connections DROP CONSTRAINT connections_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_kind_check CHECK (kind IN ('code', 'tracker', 'wiki', 'deliver'));
ALTER TABLE connections DROP CONSTRAINT connections_identity_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_identity_kind_check CHECK (identity_kind IN ('service', 'app', 'user', 'unnamed', 'atlassian', 'key', 'integration', 'vercel'));
ALTER TABLE vercel_installations ADD COLUMN connection_id text;
