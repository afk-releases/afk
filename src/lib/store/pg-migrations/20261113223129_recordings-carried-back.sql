-- A todo's recording is carried once, by its own branch's landing (AFK-7032).
-- Before, every landing of the todo carried its accepted recordings again,
-- from whichever branch it landed, moving `landed_sha` to a commit the
-- recording never ran at, and above versions already judged. This puts each
-- recording a landing of another branch carried back at the first landing of
-- its own branch after it ended, or clears the carry where that branch never
-- landed since, and marks its journey to be recorded on main where nothing
-- of main's waits, is queued or records: the other branch's landing named
-- the journey, so production's `journeys-accepted` needs a new Accept.
-- Idempotent: a recording put back sits at its own branch's landing, and
-- one cleared is carried by nothing. Expanding: it writes only values the
-- release before writes.
INSERT INTO journey_recordings (id, journey_id, repo_name, state, reasons)
SELECT DISTINCT ON (r.journey_id) gen_random_uuid()::text, r.journey_id, r.repo_name, 'waiting',
       json_build_array(t.ref || ' landed from a branch its accepted recording didn''t run on')::text
  FROM journey_recordings r
  JOIN todos t ON t.id = r.todo_id
  JOIN landings l ON l.product_id = t.product_id AND l.repo_name = r.repo_name AND l.ref = t.ref AND l.state = 'landed' AND l.landed_sha = r.landed_sha
 WHERE r.todo_id IS NOT NULL AND r.landed_sha IS NOT NULL AND l.branch IS DISTINCT FROM r.branch
   AND NOT EXISTS (SELECT 1 FROM journey_recordings m WHERE m.journey_id = r.journey_id AND m.todo_id IS NULL AND m.state IN ('waiting', 'queued', 'recording'))
 ORDER BY r.journey_id, r.changed_at DESC;

UPDATE journey_recordings r
   SET landed_sha = own.landed_sha, landed_at = own.ended_at
  FROM journey_recordings x
  JOIN todos t ON t.id = x.todo_id
  JOIN landings l ON l.product_id = t.product_id AND l.repo_name = x.repo_name AND l.ref = t.ref AND l.state = 'landed' AND l.landed_sha = x.landed_sha
  LEFT JOIN LATERAL (
    SELECT o.landed_sha, o.ended_at FROM landings o
     WHERE o.product_id = t.product_id AND o.repo_name = x.repo_name AND o.ref = t.ref AND o.state = 'landed' AND o.branch = x.branch AND o.ended_at > x.ended_at
     ORDER BY o.ended_at LIMIT 1
  ) own ON true
 WHERE r.id = x.id AND x.todo_id IS NOT NULL AND x.landed_sha IS NOT NULL AND l.branch IS DISTINCT FROM x.branch;
