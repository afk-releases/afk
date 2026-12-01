-- The architect's own state on a product (AFK-2427): the weekly check's
-- interval in days (7 unless a person sets another on its page), when the
-- check last ran and what it found, and when the kick-off last woke the role
-- to draw a baseline. One row a product, written the first time the role is
-- switched on or its interval set. `drift` is the last check's finding as
-- JSON ({ gone, undrawn }), null where it found none or never ran.
CREATE TABLE architect_state (
  product_id          text PRIMARY KEY,
  check_interval_days integer NOT NULL DEFAULT 7 CHECK (check_interval_days BETWEEN 1 AND 365),
  checked_at          timestamptz(3),
  drift               text,
  drift_woke_at       timestamptz(3),
  kicked_off_at       timestamptz(3)
);
