-- AFK-2864. Every active product has a Security lead, so every held change
-- is judged by a standard rather than reaching a person. Each active product
-- without the role gets it, on a weekly pass where it has no interval of its
-- own; an archived product gets none, and one that already has the role keeps
-- its own interval. A new product is born with both
-- (`createProductWithWorkspace`).
UPDATE products p SET security_pass_interval_days = 7
  WHERE p.status = 'active' AND p.security_pass_interval_days IS NULL
    AND NOT EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'security_lead');

-- A pass that has never run is due from its role's enabled_at
-- (`pass-schedule-sweep.ts`), so each product's is dated four hours after the
-- one before: the first passes, each reading a whole tree, come in turn over
-- a day rather than all in the first tick after the install.
WITH newly AS (
  SELECT p.id, row_number() OVER (ORDER BY p.created_at, p.id) - 1 AS n
    FROM products p
   WHERE p.status = 'active'
     AND NOT EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'security_lead')
)
INSERT INTO product_roles (product_id, role, enabled_at)
  SELECT id, 'security_lead', statement_timestamp() + n * interval '4 hours' FROM newly
  ON CONFLICT DO NOTHING;
