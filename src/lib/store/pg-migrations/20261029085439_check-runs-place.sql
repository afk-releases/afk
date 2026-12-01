-- AFK-3327 (P3 of AFK-3284's plan): where each check run ran, so the
-- landing-speed reading counts a check's minutes by place and a Mac minute is
-- never lost among pod minutes. 'mac' for a `where: mac` check, whichever
-- place ran its landing; 'colima' for an image check run in Colima's docker
-- on a Mac's afk; 'cell' for one run in the client's cell on a hub. The
-- release before writes none, so its runs and every earlier one read as
-- unrecorded. No CHECK, so a place added later needs no widening, and the
-- readers read a place they don't know as its own place.
ALTER TABLE check_runs ADD COLUMN place text;
