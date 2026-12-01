-- AFK-3330. Every active product with a lander has a tech lead, which owns
-- what a landing is held to. A lander is an unarchived repo of the product
-- landing through afk's lander (`product_repos.lander`). Each such product
-- without the role gets it, on a weekly codebase pass where it sets neither
-- a days nor a commits schedule of its own; one that already has the role
-- keeps its own schedule. A repo that gets a lander later brings the role
-- with it (`switchOnLanderRoles`).
UPDATE products p SET arch_pass_interval_days = 7
  WHERE p.status = 'active' AND p.arch_pass_interval_days IS NULL AND p.arch_pass_interval_commits IS NULL
    AND EXISTS (SELECT 1 FROM product_repos pr WHERE pr.product_id = p.id AND pr.lander = 1 AND pr.archived_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'tech_lead');

-- A pass that has never run is due from its role's enabled_at
-- (`pass-schedule-sweep.ts`), so each product's is dated four hours after the
-- one before: the first passes, each drafting a Verification standard and
-- reading a whole tree, come in turn rather than all in the first tick after
-- the install.
WITH newly AS (
  SELECT p.id, row_number() OVER (ORDER BY p.created_at, p.id) - 1 AS n
    FROM products p
   WHERE p.status = 'active'
     AND EXISTS (SELECT 1 FROM product_repos pr WHERE pr.product_id = p.id AND pr.lander = 1 AND pr.archived_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'tech_lead')
)
INSERT INTO product_roles (product_id, role, enabled_at)
  SELECT id, 'tech_lead', statement_timestamp() + n * interval '4 hours' FROM newly
  ON CONFLICT DO NOTHING;
