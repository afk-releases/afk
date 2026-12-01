-- AFK-5118. A landing asked again on the same branch after it ended in a
-- conflict keeps the place of the ask it follows: the queue orders it by
-- (asked_at, asked_seq), the first ask's (created_at, seq), not by its own.
-- An ask copies the pair from the branch's newest earlier row only where
-- that row ended `conflict`, so the place holds across repeated conflicts
-- and any other end (a failed check, landed, nothing) starts afresh. The
-- pair also marks a run of asks, which the landing figures count once
-- (Verification standard rule 2.39).
--
-- Expanding: the release before never names either column, so rows it
-- writes hold NULL, and every reader takes COALESCE(asked_at, created_at)
-- and COALESCE(asked_seq, seq). Every row already here is backfilled by
-- the same rule, so the windows the landing-speed reading compares count
-- alike before and after.
ALTER TABLE landings ADD COLUMN asked_at timestamptz(3);
ALTER TABLE landings ADD COLUMN asked_seq bigint;

WITH o AS (
  SELECT id, product_id, repo_name, ref, branch, created_at, seq,
    CASE WHEN lag(state) OVER b = 'conflict' THEN 0 ELSE 1 END AS starts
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
UPDATE landings l SET asked_at = f.a, asked_seq = f.s FROM f WHERE f.id = l.id;

CREATE INDEX idx_landings_branch ON landings (product_id, repo_name, ref, branch, created_at);
