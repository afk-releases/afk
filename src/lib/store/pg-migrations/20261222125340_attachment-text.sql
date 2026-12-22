-- A Word, Excel or PowerPoint file attached to a message is read as text at
-- send (AFK-14763), and its text is kept beside its bytes, so a message held
-- for the turn's end, or a session started again from its first message,
-- sends what the first send read without reading the file again. NULL for
-- every other kind of file, whose block is made from its bytes. Expanding:
-- a column the release before neither reads nor writes.
ALTER TABLE session_attachments ADD COLUMN text text;
