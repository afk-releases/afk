-- A repo's push branch (AFK-10294): the branch on the git of record that
-- every push of afk's main goes to in place of main, on every route, where a
-- client isn't ready to let afk write its main. Null is off, the default:
-- afk pushes main, as every repo did before. Nullable, with no default or
-- backfill: the release before neither reads nor writes it.
ALTER TABLE product_repos ADD COLUMN push_branch text;
