-- AFK-1851 (P4 of AFK-1826's plan). A pinned copy of a product is an
-- environment row named `do-copy-<sha7>-<hex>`, which the name check already
-- allows as `do-%`. These say who holds one and when it was last used, so its
-- clock ends it once its holder has ended for good or it has sat idle: the
-- holder is `session:<id>` for a Do or a Verify, or `part:<name>` for a part
-- of afk (the recorder, the replay). NULL on every other environment.
ALTER TABLE environments ADD COLUMN holder text;
ALTER TABLE environments ADD COLUMN touched_at timestamptz(3);
