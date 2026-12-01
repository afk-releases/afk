-- AFK-3142. Every change to a todo's tracked fields, kept: one append-only
-- entry per change, with what was there before, what is there after, when,
-- and who. Written by triggers on the rows themselves, so no writer skips it.
--
-- Who acted travels with the statement, never on a column that keeps the
-- last writer's value: a writer sets `afk.by` with set_config(…, true) inside
-- the very statement that writes, stamped with that statement's
-- statement_timestamp(), and a trigger believes the setting only where the
-- stamp is its own statement's. So a later statement in the same
-- transaction, and every write the release before makes, is logged as
-- unattributed rather than as whoever wrote last. A filing and an added need
-- name their filer and adder on their own rows, which the insert writes.
--
-- The triggers never refuse or fail a write. They hold no EXCEPTION block,
-- since each would open a subtransaction per row and a bulk write could
-- overflow the snapshot's cache; instead nothing in them can raise: no cast
-- that can fail, nothing on the log a row could break, and a todo already
-- gone (a cascade) is skipped rather than referenced.
--
-- The release before keeps writing todos on this store through an Install
-- now's roll, and while a hub's standby waits: each of its writes fires
-- these triggers, passes, and is logged as unattributed.
-- contracts: 20261101234634 the triggers refuse no write and only add rows to todo_history, which the release before neither reads nor writes
CREATE TABLE todo_history (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  todo_id        text NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  -- filed, title, body, acceptance, state, surfaces_on, awaits, wait_on,
  -- iced_at, needs, order, epic_id, incident, milestone_at, owner.
  field          text NOT NULL,
  before         jsonb,
  after          jsonb,
  at             timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  -- session, person or platform; null for a write that named nobody.
  by_kind        text,
  by_session_id  text,
  by_person_id   text,
  by_person_name text,
  -- The filing's transaction, on a filing entry only: a tracked change made
  -- in the same transaction folds into it rather than writing its own.
  xact           xid8
);
CREATE INDEX idx_todo_history_todo ON todo_history (todo_id, id);

-- Who the statement now running says it is: kind, session, person id and
-- name, and the todos a renumbering really moved. All null where the
-- setting is absent or another statement's.
CREATE FUNCTION todo_history_by() RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE
  v text[] := string_to_array(coalesce(current_setting('afk.by', true), ''), chr(31));
BEGIN
  IF coalesce(array_length(v, 1), 0) < 6 OR v[1] IS DISTINCT FROM statement_timestamp()::text THEN
    RETURN ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  END IF;
  RETURN ARRAY[nullif(v[2], ''), nullif(v[3], ''), nullif(v[4], ''), nullif(v[5], ''), nullif(v[6], '')];
END
$$;

-- One entry, or its fold into the filing entry its transaction wrote.
CREATE FUNCTION todo_history_log(todo text, f text, b jsonb, a jsonb, who text[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE todo_history
     SET after = CASE WHEN f = 'needs'
                      THEN after || jsonb_build_object('needs', coalesce(after -> 'needs', '[]'::jsonb) || jsonb_build_array(a ->> 'needs'))
                      ELSE after || jsonb_build_object(f, a) END
   WHERE todo_id = todo AND field = 'filed' AND xact = pg_current_xact_id()
     AND (f <> 'needs' OR a IS NOT NULL);
  IF FOUND THEN RETURN; END IF;
  INSERT INTO todo_history (todo_id, field, before, after, by_kind, by_session_id, by_person_id, by_person_name)
  VALUES (todo, f, b, a, who[1], who[2], who[3], who[4]);
END
$$;

-- A filing: what the row was filed with, by its filer.
CREATE FUNCTION todos_history_filed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO todo_history (todo_id, field, after, by_kind, by_session_id, by_person_id, by_person_name, xact)
  VALUES (
    NEW.id, 'filed',
    jsonb_build_object(
      'title', NEW.title, 'body', NEW.body, 'needs', '[]'::jsonb, 'surfaces_on', NEW.surfaces_on,
      'awaits', NEW.awaits, 'epic_id', NEW.epic_id, 'incident', NEW.incident, 'milestone_at', NEW.milestone_at,
      'acceptance', NEW.acceptance,
      'owner', CASE WHEN NEW.owner_person_id IS NULL THEN NULL
                    ELSE jsonb_build_object('id', NEW.owner_person_id, 'name', NEW.owner_person_name) END),
    CASE WHEN NEW.creator_session_id IS NOT NULL THEN 'session'
         WHEN NEW.creator_person_id IS NOT NULL THEN 'person'
         WHEN NEW.creator_part IS NOT NULL THEN 'platform' END,
    NEW.creator_session_id, NEW.creator_person_id, NEW.creator_person_name,
    pg_current_xact_id());
  RETURN NULL;
END
$$;

CREATE FUNCTION todos_history_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  who text[] := todo_history_by();
  ahead text;
BEGIN
  IF OLD.title IS DISTINCT FROM NEW.title THEN
    PERFORM todo_history_log(NEW.id, 'title', to_jsonb(OLD.title), to_jsonb(NEW.title), who);
  END IF;
  IF OLD.body IS DISTINCT FROM NEW.body THEN
    PERFORM todo_history_log(NEW.id, 'body', to_jsonb(OLD.body), to_jsonb(NEW.body), who);
  END IF;
  IF OLD.acceptance IS DISTINCT FROM NEW.acceptance THEN
    PERFORM todo_history_log(NEW.id, 'acceptance', to_jsonb(OLD.acceptance), to_jsonb(NEW.acceptance), who);
  END IF;
  IF OLD.state IS DISTINCT FROM NEW.state OR OLD.outcome IS DISTINCT FROM NEW.outcome THEN
    PERFORM todo_history_log(NEW.id, 'state',
      jsonb_build_object('state', OLD.state, 'outcome', OLD.outcome),
      jsonb_build_object('state', NEW.state, 'outcome', NEW.outcome, 'closed_by', NEW.closed_by,
        'closed_by_person', CASE WHEN NEW.closed_by_person_id IS NULL THEN NULL
                                 ELSE jsonb_build_object('id', NEW.closed_by_person_id, 'name', NEW.closed_by_person_name) END),
      who);
  END IF;
  IF OLD.surfaces_on IS DISTINCT FROM NEW.surfaces_on THEN
    PERFORM todo_history_log(NEW.id, 'surfaces_on', to_jsonb(OLD.surfaces_on), to_jsonb(NEW.surfaces_on), who);
  END IF;
  IF OLD.awaits IS DISTINCT FROM NEW.awaits THEN
    PERFORM todo_history_log(NEW.id, 'awaits', OLD.awaits, NEW.awaits, who);
  END IF;
  IF OLD.wait_on IS DISTINCT FROM NEW.wait_on THEN
    PERFORM todo_history_log(NEW.id, 'wait_on', OLD.wait_on, NEW.wait_on, who);
  END IF;
  IF OLD.iced_at IS DISTINCT FROM NEW.iced_at THEN
    PERFORM todo_history_log(NEW.id, 'iced_at', to_jsonb(OLD.iced_at), to_jsonb(NEW.iced_at), who);
  END IF;
  IF OLD.epic_id IS DISTINCT FROM NEW.epic_id THEN
    PERFORM todo_history_log(NEW.id, 'epic_id', to_jsonb(OLD.epic_id), to_jsonb(NEW.epic_id), who);
  END IF;
  IF OLD.incident IS DISTINCT FROM NEW.incident THEN
    PERFORM todo_history_log(NEW.id, 'incident', to_jsonb(OLD.incident), to_jsonb(NEW.incident), who);
  END IF;
  IF OLD.milestone_at IS DISTINCT FROM NEW.milestone_at THEN
    PERFORM todo_history_log(NEW.id, 'milestone_at', to_jsonb(OLD.milestone_at), to_jsonb(NEW.milestone_at), who);
  END IF;
  IF OLD.owner_person_id IS DISTINCT FROM NEW.owner_person_id THEN
    PERFORM todo_history_log(NEW.id, 'owner',
      CASE WHEN OLD.owner_person_id IS NULL THEN NULL ELSE jsonb_build_object('id', OLD.owner_person_id, 'name', OLD.owner_person_name) END,
      CASE WHEN NEW.owner_person_id IS NULL THEN NULL ELSE jsonb_build_object('id', NEW.owner_person_id, 'name', NEW.owner_person_name) END,
      who);
  END IF;
  -- A move in upkeep's order. A renumbering names the todos it moved, and
  -- the rest it shifted write nothing. What it now sits before is read at
  -- the statement's end, where an AFTER trigger fires.
  IF OLD.upkeep_position IS DISTINCT FROM NEW.upkeep_position
     AND (who[5] IS NULL OR NEW.id = ANY (string_to_array(who[5], ','))) THEN
    SELECT o.id INTO ahead FROM todos o
     WHERE o.product_id = NEW.product_id AND o.state = 'open' AND o.upkeep_position > NEW.upkeep_position
     ORDER BY o.upkeep_position, o.id LIMIT 1;
    PERFORM todo_history_log(NEW.id, 'order',
      jsonb_build_object('order', 'upkeep', 'position', OLD.upkeep_position),
      jsonb_build_object('order', 'upkeep', 'position', NEW.upkeep_position, 'before', ahead),
      who);
  END IF;
  RETURN NULL;
END
$$;

-- A need added names its adder on its row; a need cut names nobody there,
-- so it reads the statement's setting.
CREATE FUNCTION todo_needs_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  who text[] := todo_history_by();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.added_by_session_id IS NOT NULL OR NEW.added_by_person_id IS NOT NULL THEN
      who := ARRAY[CASE WHEN NEW.added_by_session_id IS NOT NULL THEN 'session' ELSE 'person' END,
                   NEW.added_by_session_id, NEW.added_by_person_id, NEW.added_by_person_name, NULL];
    END IF;
    PERFORM todo_history_log(NEW.todo_id, 'needs', NULL, jsonb_build_object('needs', NEW.needs_todo_id), who);
  ELSIF EXISTS (SELECT 1 FROM todos WHERE id = OLD.todo_id) THEN
    PERFORM todo_history_log(OLD.todo_id, 'needs', jsonb_build_object('needs', OLD.needs_todo_id), NULL, who);
  END IF;
  RETURN NULL;
END
$$;

-- A todo's own Roadmap row, or a milestone's: placed, moved, taken out or
-- iced. An epic's or a journey's row is no one todo's.
CREATE FUNCTION roadmap_rows_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  who text[] := todo_history_by();
  r roadmap_rows := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  todo text := substr(r.key, strpos(r.key, ':') + 1);
  was jsonb;
  became jsonb;
  ahead text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM todos WHERE id = todo) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    was := jsonb_build_object('order', 'roadmap', 'row', OLD.key, 'position', OLD.position, 'iced_at', OLD.iced_at);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.position IS NOT NULL THEN
      SELECT o.key INTO ahead FROM roadmap_rows o
       WHERE o.product_id = NEW.product_id AND o.position > NEW.position
       ORDER BY o.position, o.key LIMIT 1;
    END IF;
    became := jsonb_build_object('order', 'roadmap', 'row', NEW.key, 'position', NEW.position, 'iced_at', NEW.iced_at, 'before', ahead);
  END IF;
  PERFORM todo_history_log(todo, 'order', was, became, who);
  RETURN NULL;
END
$$;

CREATE TRIGGER todos_history_filed AFTER INSERT ON todos
  FOR EACH ROW EXECUTE FUNCTION todos_history_filed();

-- Fires only where a tracked field differs, so a write of bookkeeping
-- alone (on_activity_at, the readiness stamps) costs what it did.
CREATE TRIGGER todos_history_changed AFTER UPDATE ON todos
  FOR EACH ROW WHEN (
    OLD.title IS DISTINCT FROM NEW.title OR OLD.body IS DISTINCT FROM NEW.body
    OR OLD.acceptance IS DISTINCT FROM NEW.acceptance
    OR OLD.state IS DISTINCT FROM NEW.state OR OLD.outcome IS DISTINCT FROM NEW.outcome
    OR OLD.surfaces_on IS DISTINCT FROM NEW.surfaces_on OR OLD.awaits IS DISTINCT FROM NEW.awaits
    OR OLD.wait_on IS DISTINCT FROM NEW.wait_on OR OLD.iced_at IS DISTINCT FROM NEW.iced_at
    OR OLD.epic_id IS DISTINCT FROM NEW.epic_id OR OLD.incident IS DISTINCT FROM NEW.incident
    OR OLD.milestone_at IS DISTINCT FROM NEW.milestone_at
    OR OLD.owner_person_id IS DISTINCT FROM NEW.owner_person_id
    OR OLD.upkeep_position IS DISTINCT FROM NEW.upkeep_position
  )
  EXECUTE FUNCTION todos_history_changed();

CREATE TRIGGER todo_needs_history AFTER INSERT OR DELETE ON todo_needs
  FOR EACH ROW EXECUTE FUNCTION todo_needs_history();

CREATE TRIGGER roadmap_rows_history_placed AFTER INSERT ON roadmap_rows
  FOR EACH ROW WHEN (NEW.key LIKE 'todo:%' OR NEW.key LIKE 'milestone:%')
  EXECUTE FUNCTION roadmap_rows_history();
CREATE TRIGGER roadmap_rows_history_moved AFTER UPDATE ON roadmap_rows
  FOR EACH ROW WHEN ((NEW.key LIKE 'todo:%' OR NEW.key LIKE 'milestone:%')
    AND (OLD.position IS DISTINCT FROM NEW.position OR OLD.iced_at IS DISTINCT FROM NEW.iced_at))
  EXECUTE FUNCTION roadmap_rows_history();
CREATE TRIGGER roadmap_rows_history_out AFTER DELETE ON roadmap_rows
  FOR EACH ROW WHEN (OLD.key LIKE 'todo:%' OR OLD.key LIKE 'milestone:%')
  EXECUTE FUNCTION roadmap_rows_history();
