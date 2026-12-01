-- AFK-4588. A guardrail change is put to the Security lead at land's
-- confirming call, and judged while its landing queues. One with no verdict
-- by its turn still ends `held`, and its re-ask on the same branch now keeps
-- the place of the ask it follows, as a re-ask after a conflict does
-- (AFK-5118): an ask copies (asked_at, asked_seq) from the branch's newest
-- earlier row where that row ended `conflict` or `held`. So the landing
-- figures count a held change once, from its first ask (Verification
-- standard rule 2.39).
--
-- Every row already here is backfilled by the same rule, so the windows the
-- landing-speed reading compares count a held change alike before and after.
-- It writes values only: the release before reads both columns as now, and
-- the rows it writes copy only after a conflict, as before.
WITH o AS (
  SELECT id, product_id, repo_name, ref, branch, created_at, seq,
    CASE WHEN lag(state) OVER b IN ('conflict', 'held') THEN 0 ELSE 1 END AS starts
  FROM landings
  WINDOW b AS (PARTITION BY product_id, repo_name, ref, branch ORDER BY created_at, seq)
), r AS (
  SELECT id, product_id, repo_name, ref, branch, created_at, seq,
    sum(starts) OVER (PARTITION BY product_id, repo_name, ref, branch ORDER BY created_at, seq) AS run
  FROM o
), f AS (
  SELECT id,
    first_value(created_at) OVER p AS a,
    first_value(seq) OVER p AS s
  FROM r
  WINDOW p AS (PARTITION BY product_id, repo_name, ref, branch, run ORDER BY created_at, seq)
)
UPDATE landings l SET asked_at = f.a, asked_seq = f.s FROM f WHERE f.id = l.id
  AND (l.asked_at IS DISTINCT FROM f.a OR l.asked_seq IS DISTINCT FROM f.s);
