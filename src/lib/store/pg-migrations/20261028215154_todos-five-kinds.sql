-- AFK-3404 (P2 of AFK-3379's plan). afk reads a todo's kind, its size and
-- whether it lands a change; nobody sets a kind by hand.
--
-- This step only expands (Verification standard rule 2.3): the release
-- before still writes bug, ops and investigation and reads kind_pinned
-- while Install now rolls and the hub's standby waits. AFK-3456 narrows the
-- check to the five and drops the pin's columns once every place runs past.

-- Each pin's record, kept as a dated line on its todo before the pin stops
-- meaning anything: who pinned it, when, and as what.
UPDATE todos
   SET body = CASE WHEN rtrim(body, ' ' || chr(9) || chr(10) || chr(13)) = '' THEN '' ELSE rtrim(body, ' ' || chr(9) || chr(10) || chr(13)) || chr(10) || chr(10) END
              || '**Kind pinned** by ' || COALESCE(kind_pinned_by_person_name, 'a person')
              || COALESCE(', ' || to_char(kind_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC', '')
              || ', as ' || CASE kind WHEN 'debt' THEN 'tech debt' ELSE kind END
              || '. afk now reads every todo''s kind from its text, so the pin is kept here as its record.',
       updated_at = statement_timestamp()
 WHERE kind_pinned = 1 AND kind IS NOT NULL;

-- The old values and the new, until AFK-3456 narrows it to the five.
ALTER TABLE todos DROP CONSTRAINT IF EXISTS todos_kind_check;
ALTER TABLE todos ADD CONSTRAINT todos_kind_check CHECK (
  kind IS NULL OR kind IN ('feature','defect','debt','proof','research','bug','ops','investigation')
);

-- bug is defect's old name.
UPDATE todos SET kind = 'defect' WHERE kind = 'bug';

-- ops and investigation retire, and their todos are read again. kind_at is
-- kept as the mark the backfill finds them by: no kind, but read before.
UPDATE todos SET kind = NULL, kind_reason = NULL, kind_model = NULL
 WHERE kind IN ('ops','investigation');

-- How big afk reads the work, S to XL, and whether it lands a change in a
-- repo; both NULL until read, and lands_code stays NULL on a closed todo.
-- size takes no CHECK, which a new column on an existing table may not
-- (contractions.ts): only the reader writes it, through toTodoSize.
ALTER TABLE todos ADD COLUMN size text;
ALTER TABLE todos ADD COLUMN lands_code boolean;
