-- Each ask for a Verify that reaches the gates before its round
-- (`beforeTheRound`, src/lib/verify.ts), recorded once with how it ended
-- (AFK-11277): `opened` a round; `refused` by the gates, `refused_by`
-- naming each gate that refused it, as a JSON array of short names; or,
-- past every gate, `passed_already`, `live` (parked on a round under way),
-- `unknown_finding` (a dispute or ruling naming no finding), `capped` or
-- `ruling_refused` (a ruling that doesn't hold).
-- A refusal for code health keeps the unexplained counts beside it, NULL
-- on every other row. Metrics' Code health section counts them by week, as
-- a set, so no `seq` breaks a tie (rule 2.38).
--
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE verify_asks (
  id                    text PRIMARY KEY,
  product_id            text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  todo_id               text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  repo_name             text NOT NULL,
  head_sha              text NOT NULL,
  outcome               text NOT NULL,
  refused_by            jsonb NOT NULL DEFAULT '[]',
  unexplained_functions integer,
  unexplained_files     integer,
  unexplained_blocks    integer,
  asked_at              timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_verify_asks_product_time ON verify_asks (product_id, asked_at);
