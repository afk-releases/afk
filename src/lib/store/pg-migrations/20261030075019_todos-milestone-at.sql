-- AFK-3599. A milestone's mark moves to `milestone_at`, when it was marked,
-- so that `milestone_position` can be dropped: since AFK-3591 the order's
-- rows hold a milestone's place, and the position was only the mark. Rows
-- marked before this step read the step's own time, since the mark's time
-- was never kept.
--
-- Expand-only (Verification standard 2.3): the release before still reads
-- and writes `milestone_position` as the mark. This release writes both, and
-- the trigger keeps `milestone_at` following a write the release before makes
-- to the position alone, through an Install now's roll or after a rollback.
-- The drop that follows takes the trigger with the column.
-- contracts: 20261025152736 the trigger refuses no write and only fills milestone_at from milestone_position, which every release since that step writes as the mark
ALTER TABLE todos ADD COLUMN milestone_at timestamptz(3);

UPDATE todos SET milestone_at = statement_timestamp() WHERE milestone_position IS NOT NULL;

CREATE INDEX idx_todos_milestone_at ON todos (product_id) WHERE milestone_at IS NOT NULL;

CREATE FUNCTION todos_milestone_at_follows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.milestone_position IS NULL THEN
    NEW.milestone_at := NULL;
  ELSIF NEW.milestone_at IS NULL THEN
    NEW.milestone_at := statement_timestamp();
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER todos_milestone_at_follows
  BEFORE INSERT OR UPDATE OF milestone_position ON todos
  FOR EACH ROW EXECUTE FUNCTION todos_milestone_at_follows();
