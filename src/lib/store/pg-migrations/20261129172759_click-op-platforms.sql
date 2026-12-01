-- Click-op platforms a product or a client declares (AFK-11816): one row
-- each, a product's or a client's and never both, as credentials holds,
-- written only by the Security lead's approve of the proposing session's
-- hold (guardrails/hold.ts). `spec` is its pages, its account reading and
-- its hosts with their kinds, as JSON the store only stores and returns.
-- A name is a product's or a client's once, in any case; whether a client's
-- name meets one of its products' is afk's code's to refuse.
--
-- guardrail_holds.platform is a declaration's change, a third kind of hold
-- beside a landing's and an allow-list change (`egress`).
--
-- Expanding: new tables and new columns the release before neither reads
-- nor writes.
CREATE TABLE click_op_platforms (
  id                     text PRIMARY KEY,
  product_id             text REFERENCES products(id) ON DELETE CASCADE,
  client_id              text REFERENCES clients(id) ON DELETE CASCADE,
  name                   text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  spec                   text NOT NULL,
  why                    text NOT NULL,
  proposed_by            text NOT NULL,
  approved_by_product_id text NOT NULL,
  approved_at            timestamptz(3) NOT NULL,
  created_at             timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  updated_at             timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  CHECK (num_nonnulls(product_id, client_id) = 1)
);
CREATE UNIQUE INDEX idx_click_op_platforms_product ON click_op_platforms (product_id, lower(name)) WHERE product_id IS NOT NULL;
CREATE UNIQUE INDEX idx_click_op_platforms_client ON click_op_platforms (client_id, lower(name)) WHERE client_id IS NOT NULL;

ALTER TABLE guardrail_holds ADD COLUMN platform text;

-- Each other product of the client told of a client's declaration a hold
-- wrote (decision 13): stamped once its Security lead was told or woken,
-- taken back where the wake's start failed or the session never heard it,
-- so the guardrail sweep tells that product again.
CREATE TABLE click_op_platform_tells (
  hold_id    text NOT NULL REFERENCES guardrail_holds(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  told_at    timestamptz(3) NOT NULL,
  PRIMARY KEY (hold_id, product_id)
);

-- A check a driver's run waits on a person to pass (AFK-11816, decision
-- 20): the host the check came from, set when afk refused a press on it
-- and handed the approver the screen, cleared once they hand it back.
ALTER TABLE click_op_runs ADD COLUMN check_host text;
