-- A Mac joined with a code the hub deploying this environment minted
-- (AFK-9550): the branch's agent a Do's own environment runs in a throwaway
-- VM, whose account is the VM's own. Written once, at the join, and never
-- from a hello, so placement lets it take builds and simulator leases with
-- no root helper on this board's own record alone. A row a re-seed brings
-- back from a hello reads 0, which holds its jobs. Expanding: the release
-- before neither reads nor writes it.
ALTER TABLE macs ADD COLUMN guest integer NOT NULL DEFAULT 0;
