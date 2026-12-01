-- AFK-1945. A manager's turn is spent on the todos it served: one is
-- stamped on the row's own todo_id, and a turn that served several (a
-- readiness list, two routed batches) carries them here, in equal shares,
-- with the row's todo_id left NULL. Written once, beside the row, by the
-- writer that charges the turn; `spendTodos` in session-todo.ts is the one
-- reader. The history stamp (STEP_CODE) stamps the rows already written.
CREATE TABLE spend_shares (
  spend_id bigint NOT NULL REFERENCES spend(id) ON DELETE CASCADE,
  todo_id  text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  share    double precision NOT NULL,
  PRIMARY KEY (spend_id, todo_id)
);
CREATE INDEX idx_spend_shares_todo ON spend_shares (todo_id);
