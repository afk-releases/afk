-- AFK-9812. A client's Admin claims an installation of afk's own GitHub App
-- through the same checked flow as the reader App's, so a pending binding
-- says which App it was issued for: `reader` (afk's reader App, every
-- binding until now) or `landing` (afk's GitHub App). The callback of one
-- App never fills a binding issued for the other. Claims stay in
-- `github_installations`, keyed by installation id, which GitHub never
-- gives two Apps alike.
-- Expanding: a new column with a default. The release before neither
-- reads nor writes it, and its every binding reads as the reader App's.
ALTER TABLE github_bindings ADD COLUMN app text NOT NULL DEFAULT 'reader';
