-- AFK-3599. `milestone_position` goes: the mark is `milestone_at` since
-- 20261030075019, and nothing has read or written the position since ea78cd6.
-- The trigger that kept `milestone_at` following a position-only write from
-- an older release goes with it, and its function.
-- contracts: 20261030142006 every release carrying that step was built after ea78cd6, so none reads or writes milestone_position
DROP TRIGGER IF EXISTS todos_milestone_at_follows ON todos;
DROP FUNCTION IF EXISTS todos_milestone_at_follows();
DROP INDEX IF EXISTS idx_todos_milestone;
ALTER TABLE todos DROP COLUMN IF EXISTS milestone_position;
