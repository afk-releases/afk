-- AFK-10210. When afk handed a todo_history entry on to its product's
-- product manager: a filing, or a change of title or body, that an
-- exploration made on a product whose product manager is on. The hand-on
-- sweep claims an entry by stamping it, and the lost-tells sweep puts the
-- stamp back where the product manager never heard it. A filing's entry is
-- stamped again at each re-tell while no criteria cover its todo.
-- Expand-only: a nullable column the release before neither reads nor writes,
-- and which the history triggers leave alone.
ALTER TABLE todo_history ADD COLUMN handed_on_at timestamptz(3);
