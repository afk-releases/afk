-- AFK-14304. Guest (the Security standard's *Who is let in*, AFK-14312, and
-- the *People* row of *Classes of data*, AFK-14317), as People data afk's
-- server alone reads.
--
-- `pending_guests`: a person an Admin named before their first sign-in, by
-- name and email address, to hold Guest at a client, as a team's holder or
-- as one of its people. It grants nothing until a sign-in through the
-- installation's own issuer carries a verified `email` claim matching
-- `email` whole and without case; the first match grants Guest, binds the
-- person by their identity, and deletes the row. One not used by
-- `expires_at` (14 days) lapses, and the lapse sweep deletes it.
--
-- `guest_team_links`: a person who holds Guest at a team's client, as one
-- of that team's people, kept with the person rather than on the team's
-- record, whose people are a name and a role alone (AFK-14309).
-- `row_name` is the team's person row it was made from, for the record to
-- show beside that row.
--
-- Expanding: new tables the release before neither reads nor writes, with
-- no key referencing a table it writes.
CREATE TABLE pending_guests (
  id                    text PRIMARY KEY,
  client_id             text NOT NULL,
  team_id               text NOT NULL,
  as_holder             boolean NOT NULL,
  row_name              text,
  name                  text NOT NULL,
  email                 text NOT NULL,
  created_at            timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  created_by_person_id  text,
  created_by_name       text,
  expires_at            timestamptz(3) NOT NULL
);
CREATE INDEX idx_pending_guests_email ON pending_guests (lower(email));
CREATE INDEX idx_pending_guests_team ON pending_guests (team_id);

CREATE TABLE guest_team_links (
  team_id               text NOT NULL,
  person_id             text NOT NULL,
  row_name              text,
  linked_at             timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  linked_by_person_id   text,
  linked_by_name        text,
  PRIMARY KEY (team_id, person_id)
);
CREATE INDEX idx_guest_team_links_person ON guest_team_links (person_id);
