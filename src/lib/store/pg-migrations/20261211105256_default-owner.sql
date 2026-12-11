-- AFK-13838. A product's default owner: the person who owns from the start
-- what agents file there with no person behind it (a role's findings, the
-- ops manager's asks, the product's own role sessions), set by an Admin of
-- the product on Settings › People. Both null where the product names none,
-- and then such work stays unowned, as before. Expanding: the release
-- before neither reads nor writes them.
ALTER TABLE products ADD COLUMN default_owner_person_id text;
ALTER TABLE products ADD COLUMN default_owner_person_name text;
