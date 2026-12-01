-- A click op's Terraform run (AFK-10226, part 7a of the click ops plan):
-- the steps afk read from its markers, as `{ signedIn, planned, matched,
-- applying, applied, verified }`, each stamped as afk read it. `planned`
-- holds the plan's changes as `<actions> <address>` lines, each marked where
-- the pinned list names it, and the pinned lines the plan lacks: names and
-- actions alone, never a value. Null on any other run. `stopped` may now
-- read 'plan', a plan that didn't match its pin, so nothing was applied.
--
-- Expanding: a new nullable column nothing before reads.
ALTER TABLE click_op_runs ADD COLUMN plan jsonb;
