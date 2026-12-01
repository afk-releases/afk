-- AFK-9813. A Jira or Confluence connection may sign in with a person's
-- API token, named as theirs: `atlassian`, beside `service`, `app`, `user`
-- and `unnamed`.
-- Expanding: the CHECK only widens. The release before reads a row of a
-- kind it doesn't know as a name alone, and nothing backfills old rows.
ALTER TABLE connections DROP CONSTRAINT connections_identity_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_identity_kind_check CHECK (identity_kind IN ('service', 'app', 'user', 'unnamed', 'atlassian'));
