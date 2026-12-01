-- A repo that lands through pull requests on the client's own GitHub
-- (AFK-10411): JSON, {"merge":"checks","method":"rebase"}, where afk opens a
-- pull request for each landing in place of pushing main, and merges it once
-- the repo's rules and every check on it pass. Null is off, the default.
-- Nullable, with no default or backfill: the release before neither reads
-- nor writes it.
ALTER TABLE product_repos ADD COLUMN pull_requests text;
