-- AFK-2656. Linked todos follow their issues: the issue sweep asks each
-- tracker connection for afk's issues updated since its last look, and keeps
-- the team's replies for the todo pane and for telling once.
--
-- When the sweep last looked at a tracker connection, or null before its
-- first look, when it reads from the connection's making.
-- Expanding: a new nullable column.
ALTER TABLE connections ADD COLUMN issues_seen_at timestamptz(3);

-- The replies on the issue a linked todo stands for: the team's, as the
-- tracker gave them, and afk's own, recorded as afk posted them. One row per
-- reply, so a reply the sweep reads again is no new reply and is told once.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE issue_replies (
  id          text PRIMARY KEY,
  todo_id     text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  author      text NOT NULL,
  body        text NOT NULL,
  at          timestamptz(3) NOT NULL,
  by_afk      boolean NOT NULL DEFAULT false,
  for_ref     text,
  created_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE UNIQUE INDEX idx_issue_replies_once ON issue_replies (todo_id, at, author);
