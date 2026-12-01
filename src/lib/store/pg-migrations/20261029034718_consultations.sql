-- Consultations (AFK-2429, P4 of AFK-2399's plan): before a relationship's
-- change reaches the user, the roles on the product at its other end are
-- asked, and each answer is recorded. A consultation is about an
-- Architecture change's relationship writes (`subject` 'amendment', `writes`
-- the canonical JSON of exactly those writes, `amendment_id` the amendment
-- it was bound to when filed) or about a change that touches recorded
-- relationships without changing them (`subject` 'change', with `todo_id`,
-- `branch` and `touches`, the JSON array of the relationships it touches,
-- each by provider, consumer and kind). `subject_key` is what a second
-- `consult` over the same thing finds it by. `product_id` is the product
-- whose architect asks.
CREATE TABLE consultations (
  id            text PRIMARY KEY,
  product_id    text NOT NULL REFERENCES products(id),
  session_id    text,
  subject       text NOT NULL CHECK (subject IN ('amendment','change')),
  subject_key   text NOT NULL,
  what          text NOT NULL,
  writes        text NOT NULL DEFAULT '[]',
  touches       text NOT NULL DEFAULT '[]',
  todo_id       text,
  branch        text,
  amendment_id  text,
  created_at    timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_consultations_key ON consultations (product_id, subject_key);
CREATE INDEX idx_consultations_amendment ON consultations (amendment_id);
CREATE INDEX idx_consultations_todo ON consultations (todo_id);

-- One row per role asked on a product: `state` 'asked' where the question
-- reached it (it holds the consultation until `verdict` is written), 'off'
-- where that role isn't taking questions there, 'unreachable' where it was
-- on and the question could not reach it. Neither of the last two holds
-- anything.
CREATE TABLE consultation_asks (
  consultation_id      text NOT NULL REFERENCES consultations(id) ON DELETE CASCADE,
  product_id           text NOT NULL REFERENCES products(id),
  role                 text NOT NULL,
  state                text NOT NULL CHECK (state IN ('asked','off','unreachable')),
  verdict              text CHECK (verdict IN ('agree','object')),
  words                text,
  answered_session_id  text,
  asked_at             timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  answered_at          timestamptz(3),
  PRIMARY KEY (consultation_id, product_id, role)
);
