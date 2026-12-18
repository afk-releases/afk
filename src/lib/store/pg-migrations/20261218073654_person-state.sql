-- AFK-14300. Where a person stands on an Ask or a request (part G of
-- AFK-14150's plan): the word they set on it, On it or Blocked on…, when,
-- by whom, and a block's reason, person or team, with the request a block
-- on a team waits on and the filing session writing it. Null where nobody
-- has set one, which reads Not started, as every todo before this release
-- does.
-- Expanding: one new nullable column, which the release before neither
-- reads nor writes.
ALTER TABLE todos ADD COLUMN person_state jsonb;
