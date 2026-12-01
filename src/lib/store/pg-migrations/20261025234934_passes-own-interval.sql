-- AFK-1906. The architecture and UX passes leave the demo deck and run on
-- their own interval on every product, so a product with a demo cadence and
-- no interval of its own for a pass takes its cadence's: without one it
-- would run neither pass. Only where the cadence is on (product_manager on),
-- as `demoCadenceOn` reads it, and only an interval nobody set.
UPDATE products p SET arch_pass_interval_days = p.demo_cadence_interval_days
  WHERE p.demo_cadence_interval_days IS NOT NULL AND p.arch_pass_interval_days IS NULL
    AND EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'product_manager');
UPDATE products p SET ux_pass_interval_days = p.demo_cadence_interval_days
  WHERE p.demo_cadence_interval_days IS NOT NULL AND p.ux_pass_interval_days IS NULL
    AND EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'product_manager');

-- A deck pass still running when this lands is never told or waited on
-- again: end it, so a past deck's record does not read it as running.
UPDATE demo_deck_passes SET ended_at = statement_timestamp()
  WHERE finished_at IS NULL AND ended_at IS NULL;

-- When the ask-check sweep last woke the ops manager to run the checks it
-- reads itself (`at_assembly`), at most once a day per product.
ALTER TABLE products ADD COLUMN last_ask_check_wake_at timestamptz(3);
