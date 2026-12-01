-- AFK-11427. The cell a check run ran in, so the landing-speed reading
-- judges a check only against windows whose runs ran in the same cells: a
-- client moved to another cell otherwise reads as its products slowing. A
-- run placed in a cell is stamped at its start with the cell serving its
-- product's client; a run anywhere else, a Mac's included, keeps NULL.
--
-- Ended cell runs are filled from what the store keeps of each client's
-- latest move: a run started since the client's `cell_since` ran in the cell
-- it has, and one started before it in the cell `cell_releases` released it
-- from within a minute of that move. A run older than an earlier move, or of
-- a client with no such release, stays NULL: unknown, which the reading
-- leaves out of a window's cells. A running row is left alone, so no write of the
-- release before waits on this step.
--
-- Expanding: a new column the release before neither reads nor writes,
-- which its inserts leave NULL.
ALTER TABLE check_runs ADD COLUMN cell_id text;

UPDATE check_runs c SET cell_id = cl.cell_id
FROM products p JOIN clients cl ON cl.id = p.client_id
WHERE p.id = c.product_id AND c.place = 'cell' AND c.ended_at IS NOT NULL
  AND cl.cell_id IS NOT NULL AND cl.cell_since IS NOT NULL AND c.started_at >= cl.cell_since;

WITH moved AS (
  SELECT cl.id, cl.cell_since, (
    SELECT r.cell_id FROM cell_releases r
    WHERE r.client_id = cl.id AND r.released_at BETWEEN cl.cell_since - interval '1 minute' AND cl.cell_since + interval '1 minute'
    ORDER BY abs(extract(epoch FROM r.released_at - cl.cell_since)), r.cell_id
    LIMIT 1
  ) AS was
  FROM clients cl
  WHERE cl.cell_since IS NOT NULL
)
UPDATE check_runs c SET cell_id = m.was
FROM products p JOIN moved m ON m.id = p.client_id
WHERE p.id = c.product_id AND m.was IS NOT NULL AND c.place = 'cell' AND c.ended_at IS NOT NULL AND c.started_at < m.cell_since;
