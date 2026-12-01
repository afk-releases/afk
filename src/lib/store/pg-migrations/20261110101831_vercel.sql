-- AFK-6275. afk connects to Vercel as an integration it registers, never as
-- a person: a client's team installs it, and the callback writes the
-- installation's token as the client's delivery secret. These keep what
-- the flow needs beside it, never the token.
-- Expanding: new tables the release before neither reads nor writes.

-- A one-time state: what one press of *Connect Vercel* carries to Vercel's
-- install page and back, for one person of one client. The callback uses
-- it once, within the hour.
CREATE TABLE vercel_states (
  state       text PRIMARY KEY,
  client_id   text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  person_id   text,
  created_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  used_at     timestamptz(3)
);

-- What each installation reaches: the Vercel team, the client it serves
-- (one client per team), and the projects afk last read through its token,
-- with when and the error where the last read failed.
CREATE TABLE vercel_installations (
  team_id           text PRIMARY KEY,
  team_slug         text NOT NULL,
  client_id         text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  configuration_id  text NOT NULL,
  secret_name       text NOT NULL,
  projects          jsonb NOT NULL DEFAULT '[]'::jsonb,
  installed_at      timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  read_at           timestamptz(3),
  read_error        text
);
