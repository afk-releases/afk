-- What the server's in-process keeps held (AFK-12742): each hour's peak of
-- each keep's count, by name, as `heap-keeps.ts` reads them once a minute,
-- beside the heap on the same row. Expanding: a nullable column the release
-- before neither reads nor writes; its upsert names no new key, and its rows
-- read as having no keeps.
ALTER TABLE server_readings ADD COLUMN keeps jsonb;
