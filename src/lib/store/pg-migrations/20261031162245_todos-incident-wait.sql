-- AFK-3995. Why the ready sweep passes an open incident over, stamped on
-- the todo by the sweep itself: the line, the kind of reason it is, and
-- when that kind began. The line is rewritten when its words change, and
-- `incident_wait_since` resets only when the kind does. The sweep clears
-- all three once the incident is on Activity, loses its mark or closes.
-- Expand-only: the release before reads and writes none of them.
ALTER TABLE todos ADD COLUMN incident_wait text;
ALTER TABLE todos ADD COLUMN incident_wait_kind text;
ALTER TABLE todos ADD COLUMN incident_wait_since timestamptz(3);

CREATE INDEX idx_todos_incident_wait ON todos (id) WHERE incident_wait IS NOT NULL;
