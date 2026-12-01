-- AFK-3591 (P1 of AFK-3553's plan, ADR 0105): the order holds items. A
-- milestone is a row of the order, `milestone:<todo id>`, and no epic's
-- member; the milestones lane and its `milestone_position` order retire,
-- and so do the rows for an exploration's todos outside any epic and for
-- todos whose filer was never recorded, whose open todos are upkeep now.
-- Expand-only (Verification standard 2.3): the release before reads the
-- new rows as keys it doesn't know and leaves them alone, still orders its
-- milestones lane by `milestone_position`, which stays until AFK-3599
-- drops it, and reads the deleted rows' todos as held.

-- Each open milestone gets a row at the top, in `milestone_position` order,
-- above every other row on its product. Positions are reals, so they sit
-- just under the lowest row there.
INSERT INTO roadmap_rows (product_id, key, position, placed_at)
SELECT m.product_id,
       'milestone:' || m.id,
       coalesce((SELECT min(r.position) FROM roadmap_rows r WHERE r.product_id = m.product_id AND r.position IS NOT NULL), 1)
         - count(*) OVER (PARTITION BY m.product_id) - 1
         + row_number() OVER (PARTITION BY m.product_id ORDER BY m.milestone_position, m.id),
       statement_timestamp()
  FROM todos m
 WHERE m.state = 'open' AND m.milestone_position IS NOT NULL
ON CONFLICT (product_id, key) DO NOTHING;

-- Each open milestone leaves its epic, with a dated line on its body naming it.
UPDATE todos t
   SET body = CASE WHEN rtrim(t.body, ' ' || chr(9) || chr(10) || chr(13)) = '' THEN '' ELSE rtrim(t.body, ' ' || chr(9) || chr(10) || chr(13)) || chr(10) || chr(10) END
              || '**' || to_char(statement_timestamp() AT TIME ZONE 'UTC', 'FMDD Mon YYYY') || ':** a milestone is an item of the order of its own (AFK-3591), so it left epic '
              || e.ref || ', ' || e.title || '.',
       epic_id = NULL,
       updated_at = statement_timestamp()
  FROM epics e
 WHERE e.id = t.epic_id AND t.state = 'open' AND t.milestone_position IS NOT NULL;

-- An exploration's row and the unrecorded row retire.
DELETE FROM roadmap_rows WHERE key LIKE 'exploration:%' OR key = 'unrecorded';
