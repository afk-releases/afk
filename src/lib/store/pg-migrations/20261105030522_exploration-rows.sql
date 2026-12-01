-- AFK-4687 (ADR 0107, amending ADR 0105): an exploration's open todos that
-- no other item holds are held by its own row, `exploration:<session id>`,
-- rather than upkeep, and a new one waits in Not placed yet until a person
-- places it. So nothing already in upkeep's order stops starting, each
-- exploration with a lone open todo in that order has its row placed here,
-- after every placed row on its product, in the order of its first such
-- todo in upkeep's order. Expand-only (Verification standard 2.3): the
-- release before reads the new rows as keys it names no item by, and
-- leaves them alone. Their todos' upkeep positions stay, unread while the
-- row holds them.
INSERT INTO roadmap_rows (product_id, key, position, placed_at)
SELECT x.product_id,
       x.key,
       coalesce((SELECT max(r.position) FROM roadmap_rows r WHERE r.product_id = x.product_id AND r.position IS NOT NULL), 0)
         + row_number() OVER (PARTITION BY x.product_id ORDER BY x.first, x.key),
       statement_timestamp()
  FROM (
    SELECT t.product_id, 'exploration:' || t.creator_session_id AS key, min(t.upkeep_position) AS first
      FROM todos t
      JOIN sessions s ON s.id = t.creator_session_id AND s.altitude IN ('product', 'client') AND s.mode IS NULL
     WHERE t.state = 'open' AND t.hold IS NULL AND t.epic_id IS NULL AND t.milestone_at IS NULL
       AND t.upkeep_position IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM roadmap_rows own WHERE own.product_id = t.product_id AND own.key = 'todo:' || t.id)
     GROUP BY t.product_id, t.creator_session_id
  ) x
ON CONFLICT (product_id, key) DO NOTHING;
