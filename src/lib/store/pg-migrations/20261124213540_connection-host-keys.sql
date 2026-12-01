-- AFK-9811. A git connection over SSH signs in with a deploy key, and
-- trusts the host only by the key an Admin confirmed: `host_key` holds
-- that one known_hosts line, null until it is confirmed. Its identity is
-- the key itself (`key`, named by the host it opens), beside `service`,
-- `app`, `user` and `unnamed`. A connection Another host's move found no
-- client for keeps `client_id` null with no product, and waits at All
-- clients until an Admin there gives it to one. `fixture` marks a
-- connection to this machine's own loopback, which only an Admin at All
-- clients may make (AFK-9808's term 4): only such a connection's git calls
-- skip the host check.
-- Expanding: a new nullable column and a wider CHECK. The release before
-- reads neither, reads connections by product or by a client it names, so
-- never meets a row of no client, and reads a kind it doesn't know as a
-- name alone. 'atlassian' is AFK-9813's, and 'integration' and 'vercel'
-- AFK-9817's, listed here so this step keeps them whichever order a store
-- runs them in.
ALTER TABLE connections ADD COLUMN host_key text;
ALTER TABLE connections ADD COLUMN fixture boolean NOT NULL DEFAULT false;
-- A git connection to this machine made before now (AFK-9786's plain-HTTP
-- fixture) could only be an Admin at All clients', since a client's Admin
-- was refused plain HTTP and the host check refused this machine over HTTPS.
UPDATE connections SET fixture = true
  WHERE tool = 'git' AND reach ~* '^[a-z]+://(localhost|127(\.[0-9]+){3}|\[::1\])(:[0-9]+)?$';
ALTER TABLE connections DROP CONSTRAINT connections_identity_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_identity_kind_check CHECK (identity_kind IN ('service', 'app', 'user', 'unnamed', 'atlassian', 'integration', 'vercel', 'key'));
