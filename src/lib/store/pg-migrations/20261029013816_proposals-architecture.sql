-- AFK-2432 (P7 of AFK-2399's plan): a product manager's proposal that changes
-- the product's shape carries the architect's Architecture change. It names the
-- change by its trust todo, which keeps its identity across redrafts, where the
-- amendment row is replaced each time; Accept accepts both in one press.
ALTER TABLE proposals ADD COLUMN architecture_trust_todo_id text REFERENCES todos(id) ON DELETE SET NULL;
CREATE INDEX idx_proposals_architecture ON proposals (architecture_trust_todo_id) WHERE architecture_trust_todo_id IS NOT NULL;
