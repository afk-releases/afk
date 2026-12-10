-- AFK-13479. The tool declaration an amendment licenses, and its one spend.
-- `tool` holds `{"name":…,"spec":…}` as JSON, word for word as set_tool takes
-- it, null where the amendment carries none; a redraft keeps it. A person's
-- Accept of the amendment covers one later set_tool that matches it, on the
-- Security standard's Card answers terms (AFK-13484): `tool_spent_at` and
-- `tool_spent_by` record that call, its time and session, and a set one is
-- never spent again. `tool_writes` keeps every declaration a product sets,
-- changes or removes, with the amendment, the person whose Accept it rests
-- on and the calling session where it was written on an amendment's Accept:
-- the record those terms read for a write since the Accept. Expanding: the
-- release before neither reads nor writes them.
ALTER TABLE policy_amendments ADD COLUMN tool text;
ALTER TABLE policy_amendments ADD COLUMN tool_spent_at timestamptz(3);
ALTER TABLE policy_amendments ADD COLUMN tool_spent_by text;
CREATE TABLE tool_writes (
  id           text PRIMARY KEY,
  product_id   text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name         text NOT NULL,
  action       text NOT NULL,
  at           timestamptz(3) NOT NULL,
  session_id   text,
  amendment_id text,
  person_id    text,
  person_name  text
);
CREATE INDEX tool_writes_product_name ON tool_writes (product_id, name, at);
