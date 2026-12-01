-- AFK-5677. A todo's stops and their lifting, kept in its history: the
-- history's trigger on todos tracks `stopped_at` too, in its WHEN list as
-- well as its body. A stop is null to a stamp, a lift a stamp to null, each
-- naming who acted from afk.by as every tracked field's entry does. Nothing
-- is backfilled, so a stop made before this step has no entry.
--
-- Expanding: the release before writes stops as it did, and each now adds
-- an entry it never reads (unattributed where it named nobody), as
-- 20261102100116's triggers did for every field.
-- contracts: 20261102100116 the trigger refuses no write and only adds todo_history rows, whose every reader since that step reads an entry of any field

CREATE OR REPLACE FUNCTION todos_history_changed() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- A stop, a lift, or a stop stamped again (AFK-5677): who acted reads
  -- afk.by, and the value keeps the person the stop names, so a Do's stop
  -- on someone's word names the session as actor and that person here.
  IF OLD.stopped_at IS DISTINCT FROM NEW.stopped_at THEN
    PERFORM todo_history_log(NEW.id, 'stopped_at',
      CASE WHEN OLD.stopped_at IS NULL THEN NULL
           ELSE jsonb_build_object('at', OLD.stopped_at,
             'person', CASE WHEN OLD.stopped_by_person_id IS NULL THEN NULL
                            ELSE jsonb_build_object('id', OLD.stopped_by_person_id, 'name', OLD.stopped_by_person_name) END) END,
      CASE WHEN NEW.stopped_at IS NULL THEN NULL
           ELSE jsonb_build_object('at', NEW.stopped_at,
             'person', CASE WHEN NEW.stopped_by_person_id IS NULL THEN NULL
                            ELSE jsonb_build_object('id', NEW.stopped_by_person_id, 'name', NEW.stopped_by_person_name) END) END,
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

-- Fires only where a tracked field differs, so a write of bookkeeping
-- alone (on_activity_at, the readiness stamps) costs what it did.
CREATE OR REPLACE TRIGGER todos_history_changed AFTER UPDATE ON todos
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
    OR OLD.stopped_at IS DISTINCT FROM NEW.stopped_at
  )
  EXECUTE FUNCTION todos_history_changed();
