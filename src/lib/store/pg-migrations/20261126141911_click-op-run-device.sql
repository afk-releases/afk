-- A click op's run that signs itself in by device code (AFK-10223, part 6
-- of the click ops plan): afk keeps of it only the user code and the link it
-- read from the run's output, until when the code works, and the script's
-- exit status, as `{ code, link, until, exit }`. Null on a driver's run, and
-- on a run before its code is read. Never a token, never the script's output.
--
-- Expanding: a new nullable column nothing before reads.
ALTER TABLE click_op_runs ADD COLUMN device jsonb;
