-- AFK-4932. A Do's own clock rest after its todo has landed waits on that
-- work proving itself, whatever purpose it gave, so its card sits in
-- Proving; rest_until stamps `proving` on such a rest from now on. This
-- rewrites the rests standing before that: a `blocked` rest still ahead, on
-- an open todo on Activity with a landing of its ref that landed since its
-- card last went on. The platform's own holds keep `blocked`, as every new
-- one still writes it: a usage window's rest, whose hour is the limit mark
-- of a session on the todo, and the paused-cell, kill-switch and account
-- rests, which are written due now and so are never still ahead.
-- Expand-only: `proving` is a value every release reads and writes.
UPDATE todos t
   SET rest_for = 'proving'
 WHERE t.state = 'open'
   AND t.on_activity_at IS NOT NULL
   AND t.rest_for = 'blocked'
   AND t.rest_at > statement_timestamp()
   AND t.wait_on IS NULL
   AND EXISTS (SELECT 1 FROM landings l
                WHERE l.product_id = t.product_id AND l.ref = t.ref
                  AND l.state = 'landed' AND l.created_at >= t.on_activity_at)
   AND NOT EXISTS (SELECT 1 FROM sessions s
                    WHERE s.altitude = 'todo' AND s.attach_id = t.id
                      AND s.limited_until = t.rest_at);
