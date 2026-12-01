-- AFK-3331. Every active product with a lander has an architect, whose views
-- name the edges its tests pay to reach. A lander is an unarchived repo of
-- the product landing through afk's lander (`product_repos.lander`). Each
-- such product without the role gets it; one that already has it keeps its
-- own switch-on time. A product's first repo given a lander later brings the
-- role with it (`switchOnLanderRoles`).
--
-- The architect's first act is its kick-off, which reads the whole product
-- and drafts its Architecture. The architect sweep kicks off one that has
-- never been kicked off once its enabled_at has passed (`architect-sweep.ts`),
-- so each product's is dated four hours after the one before, two hours
-- after the tech lead's of the same turn (AFK-3330's migration), and the
-- first drawings come in turn rather than all in the first tick after the
-- install.
WITH newly AS (
  SELECT p.id, row_number() OVER (ORDER BY p.created_at, p.id) - 1 AS n
    FROM products p
   WHERE p.status = 'active'
     AND EXISTS (SELECT 1 FROM product_repos pr WHERE pr.product_id = p.id AND pr.lander = 1 AND pr.archived_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'architect')
)
INSERT INTO product_roles (product_id, role, enabled_at)
  SELECT id, 'architect', statement_timestamp() + interval '2 hours' + n * interval '4 hours' FROM newly
  ON CONFLICT DO NOTHING;
