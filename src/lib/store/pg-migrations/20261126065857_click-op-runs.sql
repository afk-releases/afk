-- A click op's driver runs (AFK-10220, part 2 of the click ops plan): each
-- session afk's server starts for an approved click op, from Approve, Open
-- the sign-in or Try again, with who pressed it, where it got to, the
-- account afk's code read on the platform, whether afk signed out, and how
-- it ended. A table of its own, so the click op's column, its hash and the
-- approval gate keyed on that hash stay as the person approved them.
--
-- `state` is starting, signing_in, doing, done, unchecked (finished, its
-- check not passed), away (nobody signed in), stopped, refused (never
-- started) or lost (its session ended under it). `stopped` says who or what
-- stopped one: 'you' (a person's Stop, by stopped_by_id and _name) or
-- 'account' (the wrong account, or one afk couldn't read).
--
-- Expanding: two new tables nothing before reads.
CREATE TABLE click_op_runs (
  id              text PRIMARY KEY,
  todo_id         text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  session_id      text REFERENCES sessions(id) ON DELETE SET NULL,
  state           text NOT NULL,
  stopped         text,
  stopped_by_id   text,
  stopped_by_name text,
  approver_id     text,
  approver_name   text NOT NULL,
  started_at      timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  sign_in_until   timestamptz(3),
  account_found   text,
  result          text,
  why             text,
  signed_out      boolean,
  ended_at        timestamptz(3)
);
CREATE INDEX idx_click_op_runs_todo ON click_op_runs (todo_id, started_at);
CREATE UNIQUE INDEX idx_click_op_runs_session ON click_op_runs (session_id);

-- Each line a run shows, in order: 'signed_in' once the account is read, and
-- a 'press' for each browser call that can change something, worded by
-- afk's code from the call itself (`tool`), with the still afk took after it
-- kept as an asset on the click op.
CREATE TABLE click_op_presses (
  id       text PRIMARY KEY,
  run_id   text NOT NULL REFERENCES click_op_runs(id) ON DELETE CASCADE,
  seq      bigserial,
  at       timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  kind     text NOT NULL,
  tool     text,
  line     text NOT NULL,
  asset_id text
);
CREATE INDEX idx_click_op_presses_run ON click_op_presses (run_id, seq);
