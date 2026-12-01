-- AFK-3227. A cell's agent removes a client's namespaces once its hub lists
-- that client in cell_releases for the cell (AFK-3154). A store restored
-- from a backup can carry a release from before the client was moved back to
-- that cell, so the release now names its move: cell_since is when the
-- client was given the cell it has, which its agent writes onto the client's
-- namespaces, and a release no newer than what is written there is ignored.
-- Both come from the hub's own clock. A client in a cell now is stamped at
-- this step, so a release of a cell it was never served by since stays
-- newer. Expanding: the release before neither reads nor writes it.
ALTER TABLE clients ADD COLUMN cell_since timestamptz(3);
UPDATE clients SET cell_since = statement_timestamp() WHERE cell_id IS NOT NULL;
