-- AFK-3295. todos.rank goes: since AFK-2910 (264d8bf2) a todo's place is
-- when it was filed, and nothing reads or writes the column. Every place
-- serving a store now runs past that commit, the hub's delivery and the
-- board's previous release included, so the column 20261028073757 kept for
-- the release before is dropped.
-- contracts: 20261028073757 the releases since AFK-2910 neither read nor write todos.rank
ALTER TABLE todos DROP COLUMN rank;
