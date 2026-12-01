-- AFK-9601. Each request staging's proxy names as Proof session, the fixture
-- identity a proof's steps answer as on a fixture board: when, the ref of the
-- session whose steps pressed (from the steps token the hub minted from its
-- own lease record, never the caller), Proof session's person id, and the
-- method and path, whose ids name the record the press answered. Written by
-- the proxy before the route runs, so every answer and message Proof session
-- gives has its pressing session on record, with no column on each table an
-- answer lands in. Append-only, and kept as audit_decisions is: record
-- retention drops none of it. Expand-only: a new table.
CREATE TABLE proof_session_presses (
  id         text PRIMARY KEY,
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  at         timestamptz(3) NOT NULL,
  ref        text NOT NULL,
  person_id  text NOT NULL,
  method     text NOT NULL,
  path       text NOT NULL
);
CREATE INDEX idx_proof_session_presses_at ON proof_session_presses (at, seq);
-- The ref of the session whose steps answered a stored Question as Proof
-- session, from the request the answer came on (x-afk-pressed-by), so its
-- sitting_answered event carries that ref and no guess. Null on every
-- answer of a person's, and on every answer before the column. Nullable,
-- with no default or backfill: the release before neither reads nor writes it.
ALTER TABLE deferred_questions ADD COLUMN pressed_by text;
