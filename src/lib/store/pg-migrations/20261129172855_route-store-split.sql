-- The store's time over every noted request (AFK-10953): in flight behind a
-- full pool, another transaction's turn, and statements of their own, in ms
-- summed per row, beside migration 116's slow_* columns, which hold the slow
-- requests' alone. A route held open by design that ends (a runner's hello,
-- an outbox post, a tool call) keeps its statements and these, so the line's
-- share of the store reads by route.
-- Expanding: NOT NULL DEFAULT 0, so the release before, which names none of
-- them in its insert, still flushes on a standby or after a rollback.
ALTER TABLE route_readings ADD COLUMN store_wait bigint NOT NULL DEFAULT 0, ADD COLUMN store_turn bigint NOT NULL DEFAULT 0, ADD COLUMN store_query bigint NOT NULL DEFAULT 0;
ALTER TABLE route_prefetches ADD COLUMN store_wait bigint NOT NULL DEFAULT 0, ADD COLUMN store_turn bigint NOT NULL DEFAULT 0, ADD COLUMN store_query bigint NOT NULL DEFAULT 0;
ALTER TABLE route_automated ADD COLUMN store_wait bigint NOT NULL DEFAULT 0, ADD COLUMN store_turn bigint NOT NULL DEFAULT 0, ADD COLUMN store_query bigint NOT NULL DEFAULT 0;
ALTER TABLE route_refetches ADD COLUMN store_wait bigint NOT NULL DEFAULT 0, ADD COLUMN store_turn bigint NOT NULL DEFAULT 0, ADD COLUMN store_query bigint NOT NULL DEFAULT 0;
