-- AFK-10868. What a command printed, as a person pasted it into an output
-- field on an ask's step (part 5 of AFK-10789's plan): one row a todo,
-- step and field, holding the text after afk's redaction rules took each
-- secret out, and nothing unredacted. The step's tick keeps only a mark
-- that it was given (`AskTick.answers`), so a list read of todos never
-- carries an output; only the reader in `store/products.ts` that a pane's
-- GET, the tick route and read_todo call reads this table, by its todo.
-- Each write takes the todo's row first and leaves rows only for the
-- output fields its standing ticks mark.
--
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE ask_outputs (
  todo_id  text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  step     integer NOT NULL,
  field    text NOT NULL,
  text     text NOT NULL,
  PRIMARY KEY (todo_id, step, field)
);
