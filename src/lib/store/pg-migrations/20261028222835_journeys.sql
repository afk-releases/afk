-- Journeys (AFK-1850, epic AFK-1847): something a person does end to end,
-- with a ref from the counter todos share, its product, title, the roles it
-- names by short name (Manager, Guest) and one line on why it matters. Its
-- test and how to run it live in the product's .afk/journeys.yaml, not here.
-- `state` is where it stands: being built (its test switched off), complete
-- (switched on and passing on main), or retired by a person.
-- Expanding: two new tables, read and written by nothing the release before has.
CREATE TABLE journeys (
  id                 text PRIMARY KEY,
  ref                text NOT NULL UNIQUE,
  product_id         text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  title              text NOT NULL,
  roles              text[] NOT NULL DEFAULT '{}',
  why                text NOT NULL,
  state              text NOT NULL DEFAULT 'being_built'
    CHECK (state IN ('being_built', 'complete', 'retired')),
  creator_session_id text,
  created_at         timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  updated_at         timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_journeys_product ON journeys (product_id);

-- A person's Accept of a journey, against the exact version and recording it
-- was made on. Written only by a person's press on the board's own origin
-- (AFK-1862); no session or tool writes, clears or carries one, and nothing
-- writes this table yet. `recording` stays loose until AFK-1861 records one.
CREATE TABLE journey_acceptances (
  id          text PRIMARY KEY,
  journey_id  text NOT NULL REFERENCES journeys(id) ON DELETE CASCADE,
  version     text NOT NULL,
  recording   text,
  person_id   text NOT NULL,
  accepted_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_journey_acceptances_journey ON journey_acceptances (journey_id);
