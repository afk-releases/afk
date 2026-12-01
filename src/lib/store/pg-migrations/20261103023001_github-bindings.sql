-- AFK-2650. GitHub connections bound to the installation of afk's reader
-- App that their team made. One App serves every client, so its key alone
-- would reach any repo where anyone installed it: a connection reaches only
-- the installation its client bound, through the checked flow.
-- Expanding: new tables and a nullable column the release before neither
-- reads nor writes.

-- A pending binding: the state an *Install afk's reader App* link carries,
-- for one person of one client and one GitHub owner. GitHub's callback
-- fills in the installation and the repos that person reaches in it, read
-- with their token, which is dropped there. Only that person's Connect
-- consumes it, once, within the hour.
CREATE TABLE github_bindings (
  state            text PRIMARY KEY,
  client_id        text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  person_id        text,
  owner            text NOT NULL,
  installation_id  bigint,
  repos            jsonb,
  created_at       timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  bound_at         timestamptz(3)
);

-- Which client an installation serves: the first to bind it, until its
-- last connection is disconnected. A second client's bind is refused.
CREATE TABLE github_installations (
  installation_id  bigint PRIMARY KEY,
  client_id        text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  owner            text NOT NULL,
  bound_at         timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);

-- The installation a GitHub connection is bound to, so Disconnect can free it.
ALTER TABLE connections ADD COLUMN installation_id bigint;
CREATE INDEX idx_connections_installation ON connections (installation_id) WHERE installation_id IS NOT NULL;
