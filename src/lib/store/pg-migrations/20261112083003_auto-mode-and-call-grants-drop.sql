-- AFK-1010. Auto-mode entries and call grants go. Since 487330c no code
-- reads or writes call_grants, deferred_questions.call or
-- do_messages.users_words, and since 402a09a none reads or writes
-- auto_mode_entries. Every place serving a store, the hub's delivery and
-- staging's included, now runs past both commits, so the tables and columns
-- are dropped. policy_amendments.entry_writes stays: the release before
-- still names it in every amendment it inserts.
-- contracts: 20261112083003 the releases since 402a09a neither read nor write any of these
--
-- First, each owner's entries are kept word for word as a record document of
-- its own: owned by the product (or the client) that held them, record = 1,
-- in folder `records`, so the copy stays in that client's reach and in its
-- log of afk's reads, and no export carries it (docs-export.ts leaves a
-- product's records out). An owner's record is split into parts of about
-- 45,000 characters, each a document with its first version, as createDoc
-- writes one (versionedCreate).
CREATE TEMP TABLE retired_entry_records ON COMMIT DROP AS
WITH e AS (
  SELECT e.product_id,
         CASE WHEN e.product_id IS NULL THEN e.client_id END AS client_id,
         coalesce(p.name, c.name, 'its owner') AS owner_name,
         row_number() OVER (PARTITION BY e.product_id, CASE WHEN e.product_id IS NULL THEN e.client_id END
                            ORDER BY e.section DESC, e.created_at, e.id) AS n,
         format(E'%s. *%s, %s, %s%s.* %s\n\n',
                row_number() OVER (PARTITION BY e.product_id, CASE WHEN e.product_id IS NULL THEN e.client_id END
                                   ORDER BY e.section DESC, e.created_at, e.id),
                left(e.id, 8), initcap(e.section), to_char(e.created_at, 'YYYY-MM-DD'),
                coalesce(', until ' || t.ref, ''), e.text) AS line
    FROM auto_mode_entries e
    LEFT JOIN products p ON p.id = e.product_id
    LEFT JOIN clients c ON c.id = e.client_id
    LEFT JOIN todos t ON t.id = e.until_todo_id
),
parted AS (
  SELECT e.*, (sum(length(line)) OVER (PARTITION BY product_id, client_id ORDER BY n) - length(line)) / 45000 AS part
    FROM e
),
grouped AS (
  SELECT product_id, client_id, owner_name, part, min(n) AS lo, max(n) AS hi, string_agg(line, '' ORDER BY n) AS body
    FROM parted
   GROUP BY product_id, client_id, owner_name, part
),
counted AS (
  SELECT g.*, count(*) OVER (PARTITION BY product_id, client_id) AS parts,
         sum(hi - lo + 1) OVER (PARTITION BY product_id, client_id) AS entries
    FROM grouped g
),
titled AS (
  SELECT c.*,
         'Retired auto-mode entries' || CASE WHEN parts > 1 THEN format(', part %s of %s', part + 1, parts) ELSE '' END AS title
    FROM counted c
)
SELECT gen_random_uuid()::text AS id, product_id, client_id, title,
       CASE WHEN parts > 1
         THEN format('Entries %s to %s of the %s auto-mode entries %s held when AFK-1010 dropped the auto_mode_entries table, word for word', lo, hi, entries, owner_name)
         ELSE format('The %s auto-mode entries %s held when AFK-1010 dropped the auto_mode_entries table, word for word', entries, owner_name)
       END AS description,
       format(E'# %s\n\nA record of the auto-mode entries %s held on %s, when AFK-1010 dropped the `auto_mode_entries` table. No session had run in auto mode since the 30 Oct 2026 cutover, so nothing read them. They are kept word for word, numbered as the table ordered them, each with the first eight characters of its id, its section, the day it was written and the todo it lasted until, where it had one. What a session may do is the accepted Ops policy''s.\n\n%s',
              title, owner_name, to_char(statement_timestamp(), 'FMDD Mon YYYY'), body) AS content
  FROM titled;

INSERT INTO documents (id, product_id, client_id, record, title, description, folder, content, version)
SELECT id, product_id, client_id, 1, title, description, 'records', content, 1 FROM retired_entry_records;

INSERT INTO document_versions (document_id, version, kind, title, description, folder, content, delta, chain, sha, added, removed,
                               writer_session_id, person_id, person_name, product_id, client_id, todo_id, session_id, role_job, record, plan)
SELECT id, 1, 'create', title, description, 'records', content, NULL, 0, md5(content), length(content), 0,
       NULL, NULL, NULL, product_id, client_id, NULL, NULL, NULL, 1, 0
  FROM retired_entry_records;

DROP TABLE auto_mode_entries;
DROP TABLE call_grants;
ALTER TABLE deferred_questions DROP COLUMN call;
ALTER TABLE do_messages DROP COLUMN users_words;
