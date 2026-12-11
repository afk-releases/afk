-- AFK-13841. Whose an approval or an ask is, where someone assigned it: one
-- row per item, by its assign key (`assignOf` in `inbox-address.ts`:
-- `card:<question id>`, `amendment:<id>`, `held:<id>`, `ask:<todo id>`). The
-- assignee reaches it in their own tab and is pushed it, while anyone in its
-- group can still press it. A row goes once its item leaves the Inbox (the
-- push tick prunes it) or someone picks Nobody. Expanding: a new table the
-- release before neither reads nor writes.
CREATE TABLE inbox_assignments (
  key            text PRIMARY KEY,
  person_id      text NOT NULL,
  person_name    text NOT NULL,
  by_person_id   text,
  by_person_name text,
  at             timestamptz(3) NOT NULL
);
