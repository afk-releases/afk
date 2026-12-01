-- AFK-12591. A write of a credential's row whose copies in OpenBao are still
-- being written or deleted: what it is (an add, a change of reach from the
-- reach it records, or a Remove, with the segment new content was staged in),
-- as JSON, and when it was taken. While a row of an owner's variable
-- carries one, every other write of that variable is refused, and a change a
-- restart cut is finished by the leader once it is older than the slowest
-- copy work. Null on every other row.
--
-- Expanding: the release before neither reads nor writes them.
ALTER TABLE credentials ADD COLUMN change text, ADD COLUMN change_at timestamptz(3);
