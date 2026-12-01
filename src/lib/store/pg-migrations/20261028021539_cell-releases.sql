-- AFK-3154. A cell's agent removed the namespaces of every client its hub
-- didn't name, so a board that didn't know a cell's clients (a restored one)
-- had it delete them all. It now removes a client's only once its hub has
-- released that client from the cell: a row here, written when the client's
-- cell moves away from it or a person drains it on the Cells card, and
-- deleted when the client is assigned that cell again. What a cell holds
-- that is neither assigned nor released, its agent says at hello, kept in
-- cells.unclaimed as JSON for the Cells card. Expanding: the release before
-- neither reads nor writes either. A client is held by id alone, since a
-- cell can hold one its board has never known, and a drain releases that too.
CREATE TABLE cell_releases (
  cell_id text NOT NULL REFERENCES cells(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  released_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (cell_id, client_id)
);
ALTER TABLE cells ADD COLUMN unclaimed text;
