-- AFK-2628. What each cell's cluster can do, as its agent last read it at a
-- hello: the Kubernetes version, its sessions' nodes with their allocatable,
-- and what its probe found of swap, throttling and resizing in place. JSON,
-- as the cell's other reports are kept. Null until an agent that reads it
-- says hello.
ALTER TABLE cells ADD COLUMN capabilities text;
