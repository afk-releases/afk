-- A slow request's time split by stage (AFK-7934), summed per row beside
-- the store's split of migration 116's slow_* columns: the proxy, the
-- issuer keys' fetch inside it, the wait on kept readings, the render to
-- the answer's first byte, the answer to its last, and the thread held
-- over the look (`route-timings.ts`).
-- Expanding: NOT NULL DEFAULT 0, so the release before, which names none of
-- them in its insert, still flushes on a standby or after a rollback.
ALTER TABLE route_readings ADD COLUMN slow_proxy bigint NOT NULL DEFAULT 0, ADD COLUMN slow_keys bigint NOT NULL DEFAULT 0, ADD COLUMN slow_kept bigint NOT NULL DEFAULT 0, ADD COLUMN slow_render bigint NOT NULL DEFAULT 0, ADD COLUMN slow_answer bigint NOT NULL DEFAULT 0, ADD COLUMN slow_held bigint NOT NULL DEFAULT 0;
ALTER TABLE route_prefetches ADD COLUMN slow_proxy bigint NOT NULL DEFAULT 0, ADD COLUMN slow_keys bigint NOT NULL DEFAULT 0, ADD COLUMN slow_kept bigint NOT NULL DEFAULT 0, ADD COLUMN slow_render bigint NOT NULL DEFAULT 0, ADD COLUMN slow_answer bigint NOT NULL DEFAULT 0, ADD COLUMN slow_held bigint NOT NULL DEFAULT 0;
ALTER TABLE route_automated ADD COLUMN slow_proxy bigint NOT NULL DEFAULT 0, ADD COLUMN slow_keys bigint NOT NULL DEFAULT 0, ADD COLUMN slow_kept bigint NOT NULL DEFAULT 0, ADD COLUMN slow_render bigint NOT NULL DEFAULT 0, ADD COLUMN slow_answer bigint NOT NULL DEFAULT 0, ADD COLUMN slow_held bigint NOT NULL DEFAULT 0;
