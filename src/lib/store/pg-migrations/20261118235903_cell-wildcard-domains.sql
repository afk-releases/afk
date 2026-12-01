-- AFK-7716. The domain an Admin names for a cell's wildcard at Add a cell,
-- by the id its join token carries: the hub hands a chart entry that names
-- only a domain to the one joined cell whose row here names it, never to a
-- cell by what its own hello reports. Written before the cell has a row, so
-- no key to `cells`; a token never traded leaves a row nothing reads.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE cell_wildcard_domains (
  cell_id  text PRIMARY KEY,
  domain   text NOT NULL,
  named_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_cell_wildcard_domains_domain ON cell_wildcard_domains (domain);
