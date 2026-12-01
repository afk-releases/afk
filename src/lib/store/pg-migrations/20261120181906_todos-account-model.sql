-- AFK-8575. A todo pinned to a Kiro account (AFK-7264) may also name the
-- Kiro model its Do runs on, as the seat's ListAvailableModels names it
-- (`auto`, `gpt-5.6-terra`): its Do starts and resumes on that ID as it is,
-- past the dials and the account's model map. Null, as every todo reads
-- before this step, runs the model the dials give it, as before. A change of
-- the pin clears it (`setTodoAccount`), since another seat may not serve it.
ALTER TABLE todos ADD COLUMN account_model text;
