-- AFK-3166 (D2 of AFK-3141's plan). What a model read of a todo's waits from
-- its title and body, on create and each settled edit, as the kind is read:
-- the anchor a production proof waits for, the window or cadenced event
-- after it, and the todos whose landing its proof waits for. Its JSON is a
-- `WaitReading` (todo-waits.ts); NULL until read. The schedule reads it;
-- no agent's read of a todo returns it.
ALTER TABLE todos ADD COLUMN wait_reading text;
ALTER TABLE todos ADD COLUMN wait_read_at timestamptz(3);
ALTER TABLE todos ADD COLUMN wait_read_model text;
