-- AFK-8606. A client exploration's questions are stored as a product
-- session's are, where its person isn't in its turn, and such a session has
-- no product: its row names the client instead. Each row names exactly one
-- of the two, which `deferQuestion` holds rather than a CHECK, since a new
-- CHECK on this table would refuse a release that predates it (Verification
-- standard 2.3). Expanding: the release before writes a product on every
-- row and never reads `client_id`, and its readers drop a row whose product
-- they can't name (the Inbox's open and settled questions), so a client's
-- row stays out of its sight rather than failing it.
ALTER TABLE deferred_questions ALTER COLUMN product_id DROP NOT NULL;
ALTER TABLE deferred_questions ADD COLUMN client_id text REFERENCES clients(id) ON DELETE CASCADE;
CREATE INDEX idx_deferred_questions_client_open ON deferred_questions (client_id)
  WHERE client_id IS NOT NULL AND answered_at IS NULL AND withdrawn_at IS NULL;
