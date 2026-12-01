-- AFK-10869. Can't do this… names the step that went wrong, and may carry
-- what the command printed (part 6 of AFK-10789's plan). A send-back keeps
-- the step it was sent back at and the person who sent it on the todo, as
-- it keeps its time and reason, and the output, redacted with afk's rules
-- before it is written, in its own table, one row a todo, so neither a list
-- read nor a whole todo's read carries it. Only the reader in
-- `store/products.ts` reads it, redacting again with the rules of the read.
-- Each send-back writes the row afresh, and one with no output deletes it.
--
-- Expanding: the release before neither reads nor writes either.
ALTER TABLE todos ADD COLUMN sent_back_step integer;
ALTER TABLE todos ADD COLUMN sent_back_by text;

CREATE TABLE ask_sent_back_outputs (
  todo_id  text PRIMARY KEY REFERENCES todos(id) ON DELETE CASCADE,
  text     text NOT NULL
);
