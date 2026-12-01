-- AFK-2676. A milestone: a todo for a final act, whose needs are what must
-- close first. Set marks the todo a milestone, and its value orders its
-- product's milestones on the Roadmap's strip, as a person drags them. NULL
-- is every other todo. Closing keeps it, so a reopened milestone comes back
-- where it was.
ALTER TABLE todos ADD COLUMN milestone_position double precision;
CREATE INDEX idx_todos_milestone ON todos (product_id, milestone_position) WHERE milestone_position IS NOT NULL;
