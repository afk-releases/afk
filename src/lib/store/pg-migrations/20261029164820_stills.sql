-- A todo's still (AFK-1866, P8 of AFK-1826's plan): the screenshot that
-- meets its `Still:` line, taken after it lands and put to a person in the
-- Inbox. A Do names it (`name_still`): the repo, the check in that repo's
-- .afk/checks.yaml that runs the product's own test, the test, and the name
-- of the attachment the test leaves in its report. Once that todo's landing
-- of that repo has landed, the stills sweep runs the test once more at the
-- landed commit and keeps the attachment under AFK_HOME/stills. A still that
-- can't be taken, or a landed todo whose criteria name `Still:` with nothing
-- named, is failed and keeps one fix todo (`fix_ref`), and never reaches the
-- Inbox. While a still is named it may be named again, so a todo has at most
-- one named still per repo.
-- Expanding: new tables the release before neither reads nor writes.
CREATE TABLE stills (
  id           text PRIMARY KEY,
  product_id   text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  todo_id      text NOT NULL,
  todo_ref     text NOT NULL,
  repo_name    text NOT NULL,
  -- The criteria's `Still:` line, as it read when the still was named or found never named.
  line         text,
  -- What the Do named; null on a still that was never named.
  check_name   text,
  test_file    text,
  test_name    text,
  attachment   text,
  state        text NOT NULL CHECK (state IN ('named', 'taking', 'taken', 'failed')),
  landing_id   text,
  sha          text,
  file         text,
  media_type   text,
  error        text,
  fix_ref      text,
  session_id   text,
  named_at     timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  taken_at     timestamptz(3)
);
CREATE INDEX idx_stills_product ON stills (product_id, state);
CREATE INDEX idx_stills_todo ON stills (todo_id);
CREATE UNIQUE INDEX idx_stills_named ON stills (todo_id, repo_name) WHERE state = 'named';

-- A person's answer to a taken still: Accept, naming the landed commit as the
-- version they saw, or Redirect with their words, to the product manager
-- where it is on, or an exploration started for them (`session_id`). Written
-- only by a person's press on the board's own origin; no session or tool
-- writes one. A still is answered once: the row is the press's claim, so two
-- presses arriving together write one answer.
CREATE TABLE still_answers (
  id          text PRIMARY KEY,
  still_id    text NOT NULL REFERENCES stills(id) ON DELETE CASCADE,
  how         text NOT NULL CHECK (how IN ('accepted', 'redirected')),
  version     text,
  words       text,
  person_id   text NOT NULL,
  sent_to     text CHECK (sent_to IN ('product_manager', 'exploration')),
  session_id  text,
  answered_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE UNIQUE INDEX idx_still_answers_still ON still_answers (still_id);
