-- A todo's failed journey recording or still, let through its Accepts gate
-- by a person (AFK-5870, on the tech lead's terms of 8 Nov 2026). The Do on
-- the todo asks first, with its words on why the failure is outside its
-- branch (`wait_for({ accepted, let_through })`): one row per failed line,
-- `line` naming the recording or the still, at the head it ran at. The ask
-- is the line's Inbox item until a person answers it: `answer` is
-- `let_through`, with their reason, or `sent_back` to the Do, with their
-- words. Only a person's press on the board's own origin writes an answer.
-- A let-through is no Accept: it is never in `journey_acceptances`, so
-- production's `journeys-accepted` never reads one.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE journey_let_throughs (
  id          text PRIMARY KEY,
  todo_id     text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('journey', 'still')),
  journey_id  text REFERENCES journeys(id) ON DELETE CASCADE,
  line        text NOT NULL,
  repo_name   text NOT NULL,
  sha         text NOT NULL,
  asked_words text NOT NULL,
  asked_by    text,
  asked_at    timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  answer      text CHECK (answer IN ('let_through', 'sent_back')),
  words       text,
  person_id   text,
  answered_at timestamptz(3),
  CHECK ((kind = 'journey') = (journey_id IS NOT NULL)),
  CHECK ((answer IS NULL) = (person_id IS NULL AND answered_at IS NULL AND words IS NULL))
);
CREATE UNIQUE INDEX idx_journey_let_throughs_line ON journey_let_throughs (line);
CREATE INDEX idx_journey_let_throughs_todo ON journey_let_throughs (todo_id);
CREATE INDEX idx_journey_let_throughs_asked ON journey_let_throughs (asked_at) WHERE answer IS NULL;
