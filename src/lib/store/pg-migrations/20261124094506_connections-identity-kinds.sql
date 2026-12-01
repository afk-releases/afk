-- AFK-9786. A connection's identity may now be a login the host names
-- (`user`: GitHub's /user answers alike for a person and a machine user)
-- or a token the host doesn't name (`unnamed`), beside `service` and
-- `app`. The Git over HTTPS tool writes them.
-- Expanding: the CHECK only widens. The release before reads a row of a
-- kind it doesn't know as a name alone, and nothing backfills old rows.
ALTER TABLE connections DROP CONSTRAINT connections_identity_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_identity_kind_check CHECK (identity_kind IN ('service', 'app', 'user', 'unnamed'));
