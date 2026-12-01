-- AFK-4718. A row held for a role recorded only the role's job, whether
-- the route reached that role as the todo's filer (the origin rung) or by
-- the hop past it. Only an origin's forward goes on past it when the Do
-- asks again, so a role that filed the todo and forwarded a held question
-- sent it to the user, never to the role its kind names. 1 where the row
-- is held for a role reached as the todo's filer. Expanding: null is a
-- hop's, an origin's that is no role ('origin' in held_for says so), or a
-- row from before, and the release before neither reads nor writes it.
ALTER TABLE deferred_questions ADD COLUMN held_origin integer;
