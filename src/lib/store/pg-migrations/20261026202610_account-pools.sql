-- AFK-2754. Each level (All clients, a client, a product) runs on a pool of
-- Claude accounts, and a spawn picks one of them. A member row is one
-- account in one level's own pool: All clients' where both ids are null, a
-- client's where `client_id` names it, a product's where `product_id` does.
-- A level with no rows uses the pool of the level above it. `stop_at` is a
-- subscription's ceiling as a whole percentage of its week, null for none
-- (100, or a paid account, whose budgets stop it).
--
-- Filled from today's model: All clients' pool is the default account
-- (`accounts.is_default`), and each client naming an account
-- (`clients.account_id`) gets a pool of that one account. From this release
-- nothing reads those two columns, but the two writes today's screens make
-- (the client's account patch and Make default) still write them beside the
-- pool, so the release before reads the truth if the board rolls back.
-- Expanding: the release before neither reads nor writes this table. The
-- columns go with AFK-2757, which retires those writes.
CREATE TABLE account_pool_members (
  -- The order members joined in, which a timestamp can't keep within a millisecond.
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  client_id  text REFERENCES clients(id) ON DELETE CASCADE,
  product_id text REFERENCES products(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts(id),
  stop_at    smallint CHECK (stop_at BETWEEN 1 AND 100),
  added_at   timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  CHECK (client_id IS NULL OR product_id IS NULL)
);
CREATE UNIQUE INDEX idx_account_pool_members
  ON account_pool_members (COALESCE(client_id, ''), COALESCE(product_id, ''), account_id);
CREATE INDEX idx_account_pool_members_account ON account_pool_members (account_id);

INSERT INTO account_pool_members (client_id, product_id, account_id)
  SELECT NULL, NULL, id FROM accounts WHERE is_default = 1;
INSERT INTO account_pool_members (client_id, product_id, account_id)
  SELECT id, NULL, account_id FROM clients WHERE account_id IS NOT NULL ORDER BY id;
