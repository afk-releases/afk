-- The recurring sitting retires into the Inbox (AFK-1955, P5 of AFK-1909's
-- plan): a deck is now only a kick-off, prepared when the product manager is
-- first switched on or when a person holds one. No product keeps a demo
-- cadence. The three columns stay, unread and unwritten, as
-- demo_slides.rehearsal_started_at did.
--
-- A cadence product's newest deck still open becomes history. Where a slide
-- on it was answered it is held, as a replaced deck always was (AFK-382).
-- Where nobody sat it, it is failed rather than held: a hold would make its
-- build read as shown at a sitting (newestShownBuild), which it never was.
-- announced_at is stamped so its failure sends no push.
WITH cadence AS (
  SELECT id FROM products WHERE demo_cadence_interval_days IS NOT NULL
), newest AS (
  SELECT DISTINCT ON (d.product_id) d.id
    FROM demo_decks d JOIN cadence c ON c.id = d.product_id
   ORDER BY d.product_id, d.created_at DESC, d.rowid DESC
), open AS (
  SELECT d.id,
         EXISTS (SELECT 1 FROM demo_slides s WHERE s.deck_id = d.id
                  AND s.outcome IN ('accepted', 'rejected', 'redirected', 'answered')) AS attended
    FROM demo_decks d JOIN newest n ON n.id = d.id
   WHERE d.held_at IS NULL
)
UPDATE demo_decks d
   SET held_at = CASE WHEN o.attended THEN statement_timestamp() ELSE d.held_at END,
       assembly_failed_at = CASE WHEN o.attended OR d.assembly_failed_at IS NOT NULL THEN d.assembly_failed_at ELSE statement_timestamp() END,
       assembly_failed_reason = CASE WHEN o.attended OR d.assembly_failed_at IS NOT NULL THEN d.assembly_failed_reason ELSE 'retired with the recurring sitting' END,
       announced_at = COALESCE(d.announced_at, statement_timestamp())
  FROM open o
 WHERE d.id = o.id;

UPDATE products
   SET demo_cadence_interval_days = NULL,
       demo_cadence_hour = NULL,
       last_demo_wake_at = NULL
 WHERE demo_cadence_interval_days IS NOT NULL
    OR demo_cadence_hour IS NOT NULL
    OR last_demo_wake_at IS NOT NULL;
