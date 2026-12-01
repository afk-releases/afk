-- AFK-5363. A product's role sessions by when each was made, so the ops
-- manager's tab seeks the sessions that could have rested in its window
-- (`needsYouStmt` in `ops.ts`) rather than walking every session the
-- product ever had. `sessions` held 14,073 rows and 8 MB on 18 Nov 2026, so
-- the build takes milliseconds in the step's transaction.
-- Expanding: a new index the release before neither reads nor writes.
CREATE INDEX idx_sessions_product_mode_at ON sessions (attach_id, mode, created_at) WHERE altitude = 'product';
