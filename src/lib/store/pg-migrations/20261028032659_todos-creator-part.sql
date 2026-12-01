-- The part of afk that filed a todo with no session behind it (AFK-3213):
-- the lander's flaky-test fixes, the release train's changes asked on a
-- release, and release proof's todo. Its creator stays 'agent', so the
-- release before still reads every row; only a sessionless agent row with no
-- part is one filed before afk recorded who filed, and only it stays out of
-- upkeep. Its values are TodoFilingPart's ('lander', 'release_train',
-- 'release_proof'), held by the one writer, createTodo: a CHECK on an
-- existing table reads as a contraction (AFK-2024), and a new part would
-- need a step of its own.
ALTER TABLE todos ADD COLUMN creator_part text;

-- Rows those parts filed before the column, where each can be told apart from
-- a legacy row; anything else sessionless stays as it was.
UPDATE todos SET creator_part = 'release_train'
 WHERE creator = 'agent' AND creator_session_id IS NULL AND creator_part IS NULL
   AND id IN (SELECT todo_id FROM record_releases WHERE todo_id IS NOT NULL);

UPDATE todos SET creator_part = 'release_proof'
 WHERE creator = 'agent' AND creator_session_id IS NULL AND creator_part IS NULL
   AND title LIKE 'Release proof: afk %'
   AND body LIKE 'This todo is afk-integration''s release proof (AFK-1368).%';

UPDATE todos SET creator_part = 'lander'
 WHERE creator = 'agent' AND creator_session_id IS NULL AND creator_part IS NULL
   AND title LIKE '% passes only on a retry'
   AND body LIKE 'Filed by the lander (AFK-3086):%';
