-- AFK-13833. A person's message carrying a file other than an image, sent
-- while its session's turn runs, held for the turn's end: Claude Code builds a
-- message queued mid-turn from its text and image blocks alone, so a
-- document sent then never reaches the model. One row a held message:
--   - `event_seq` names the session's `user_input` event, which holds the
--     words, the person and the attachments' refs, so this row keeps no
--     words of its own and nothing here outlives that event's month.
--   - `told_at`, `told_to` and `told_in` say which life claimed it and the
--     message it went in (AFK-10649); `heard_at` is the engine's word that
--     it joined the conversation, as on `do_messages`.
--   - `refused_at` and `refusal` say it can never go: its todo closed, its
--     session has no conversation to resume, or its revives kept failing.
--   - `carried_at` says its session's process ended first and afk revives
--     the session for it; `tries` counts the revives that failed, and
--     `next_try_at` holds the next off until then.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE held_messages (
  id          text PRIMARY KEY,
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  event_seq   bigint NOT NULL,
  created_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  told_at     timestamptz(3),
  told_to     text,
  told_in     text,
  heard_at    timestamptz(3),
  refused_at  timestamptz(3),
  refusal     text,
  carried_at  timestamptz(3),
  tries       integer NOT NULL DEFAULT 0,
  next_try_at timestamptz(3)
);
CREATE INDEX idx_held_messages_waiting ON held_messages (session_id, event_seq) WHERE heard_at IS NULL AND refused_at IS NULL;
CREATE INDEX idx_held_messages_unheard ON held_messages (told_to) WHERE told_to IS NOT NULL AND heard_at IS NULL;
