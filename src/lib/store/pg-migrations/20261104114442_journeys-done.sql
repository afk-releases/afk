-- AFK-3788. Each journey keeps how many todos closed as done name it, so the
-- order's read (`orderItems`, made on every order read) counts a journey's
-- done from its row rather than matching every closed todo's criteria each
-- time. A todo names a journey on a `Journey:` line of its criteria, or of
-- its epic's where it has none of its own, as `journeysNamed` reads one;
-- `afk_names_journey` is that match, which the triggers and the order's
-- read of open namers share.
--
-- The triggers keep `done` by +1 and -1 as a todo closes, reopens, changes
-- its criteria, epic or product, and as an epic's criteria change or it is
-- deleted, so two closes at once each add theirs under the row's lock, and
-- a close and an edit of its epic's criteria meet on the epic's row. A
-- journey counts its namers once as it is made, which a close committing in
-- the same instant can miss: a ref is new then, and nothing names it yet.
--
-- Expand-only (Verification standard 2.3): a new column with a default, a
-- function and triggers that refuse no write. The release before reads
-- neither and still counts as it did, and its writes fire the triggers, so
-- the column stays right under it through an Install now's roll or a
-- rollback. The triggers are made before the count, so the lock they take
-- holds a close back until the count is done.
-- contracts: 20261104114442 the triggers refuse no write the release before makes and write only journeys.done, which it neither reads nor writes
ALTER TABLE journeys ADD COLUMN done integer NOT NULL DEFAULT 0;

CREATE FUNCTION afk_names_journey(criteria text, ref text) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(criteria ILIKE '%' || ref || '%'
    AND criteria ~* ('(?n)^\s*(\d+[.)]\s*)?journey\s*:.*\y' || ref || '\y'), false)
$$;

-- A todo closed as done counts under each journey on its product that its criteria name.
-- An epic's criteria are read under a share lock: a close waits behind an
-- uncommitted edit of them and then reads what it committed, and an edit
-- that comes second waits for the close, whose member its count then sees.
CREATE FUNCTION todos_journey_done() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  criteria text;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.state = 'closed' AND OLD.outcome = 'done' THEN
    criteria := coalesce(OLD.acceptance, (SELECT acceptance FROM epics WHERE id = OLD.epic_id FOR SHARE));
    UPDATE journeys SET done = done - 1 WHERE product_id = OLD.product_id AND afk_names_journey(criteria, ref);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.state = 'closed' AND NEW.outcome = 'done' THEN
    criteria := coalesce(NEW.acceptance, (SELECT acceptance FROM epics WHERE id = NEW.epic_id FOR SHARE));
    UPDATE journeys SET done = done + 1 WHERE product_id = NEW.product_id AND afk_names_journey(criteria, ref);
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER todos_journey_done
  AFTER UPDATE OF state, outcome, acceptance, epic_id, product_id ON todos
  FOR EACH ROW
  WHEN ((OLD.state = 'closed' AND OLD.outcome = 'done') OR (NEW.state = 'closed' AND NEW.outcome = 'done'))
  EXECUTE FUNCTION todos_journey_done();

CREATE TRIGGER todos_journey_done_rows
  AFTER INSERT OR DELETE ON todos
  FOR EACH ROW EXECUTE FUNCTION todos_journey_done();

-- An epic's criteria stand for each member's that has none, so a change to
-- them moves every such member closed as done. Before a delete, while its
-- members still name it: the delete then clears their epic, and the todos
-- trigger finds no criteria left to take away.
CREATE FUNCTION epics_journey_done() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  next text := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW.acceptance END;
BEGIN
  UPDATE journeys j
     SET done = j.done
       + (SELECT count(*) FROM todos t
           WHERE t.epic_id = OLD.id AND t.acceptance IS NULL AND t.state = 'closed' AND t.outcome = 'done'
             AND t.product_id = j.product_id)::integer
       * (CASE WHEN afk_names_journey(next, j.ref) THEN 1 ELSE -1 END)
   WHERE afk_names_journey(next, j.ref) <> afk_names_journey(OLD.acceptance, j.ref);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER epics_journey_done
  AFTER UPDATE OF acceptance ON epics
  FOR EACH ROW WHEN (OLD.acceptance IS DISTINCT FROM NEW.acceptance)
  EXECUTE FUNCTION epics_journey_done();

CREATE TRIGGER epics_journey_done_delete
  BEFORE DELETE ON epics
  FOR EACH ROW EXECUTE FUNCTION epics_journey_done();

-- A journey made, or moved to another ref or product, counts its namers afresh.
CREATE FUNCTION journeys_done_counted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE journeys SET done = (SELECT count(*) FROM todos t LEFT JOIN epics e ON e.id = t.epic_id
                               WHERE t.product_id = NEW.product_id AND t.state = 'closed' AND t.outcome = 'done'
                                 AND afk_names_journey(coalesce(t.acceptance, e.acceptance), NEW.ref))
   WHERE id = NEW.id;
  RETURN NULL;
END
$$;

CREATE TRIGGER journeys_done_counted
  AFTER INSERT OR UPDATE OF ref, product_id ON journeys
  FOR EACH ROW EXECUTE FUNCTION journeys_done_counted();

-- What the journeys made before this step count.
UPDATE journeys j
   SET done = (SELECT count(*) FROM todos t LEFT JOIN epics e ON e.id = t.epic_id
                WHERE t.product_id = j.product_id AND t.state = 'closed' AND t.outcome = 'done'
                  AND afk_names_journey(coalesce(t.acceptance, e.acceptance), j.ref));

-- The order's read takes the open todos of each product; with this it reads them alone.
CREATE INDEX idx_todos_open ON todos (product_id) WHERE state = 'open';
