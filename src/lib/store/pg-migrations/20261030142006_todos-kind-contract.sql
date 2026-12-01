-- AFK-3456, the contract half of AFK-3404's kinds (Verification standard
-- rule 2.3). Every place serving a store runs past fe903a9, which stopped
-- writing bug, ops and investigation and reading kind_pinned: the hub's
-- delivery at 2d1cbc0 and the board's Install now at 0e518ab5.
-- contracts: 20261028215154 the releases since AFK-3404 write only the five kinds and never touch kind_pinned or its person columns

-- A release before may have written an old word during its roll, after
-- 20261028215154 ran: mapped as that step mapped them, kind_at kept as the
-- backfill's mark.
UPDATE todos SET kind = 'defect' WHERE kind = 'bug';
UPDATE todos SET kind = NULL, kind_reason = NULL, kind_model = NULL
 WHERE kind IN ('ops','investigation');

ALTER TABLE todos DROP CONSTRAINT IF EXISTS todos_kind_check;
ALTER TABLE todos ADD CONSTRAINT todos_kind_check CHECK (
  kind IS NULL OR kind IN ('feature','defect','debt','proof','research')
);

-- The pin's record is each pinned todo's dated line, written by 20261028215154.
ALTER TABLE todos DROP COLUMN kind_pinned;
ALTER TABLE todos DROP COLUMN kind_pinned_by_person_id;
ALTER TABLE todos DROP COLUMN kind_pinned_by_person_name;
