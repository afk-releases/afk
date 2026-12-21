-- When a person who may answer a waiting amendment first opened its Inbox
-- item (AFK-14600), and who: an Accept that followed a read then reads apart
-- from one that didn't. Written once, while the amendment waits, and never
-- again. Null on every amendment nobody opened while it waited. Expanding:
-- columns the release before neither reads nor writes.
ALTER TABLE policy_amendments ADD COLUMN opened_at timestamptz(3);
ALTER TABLE policy_amendments ADD COLUMN opened_by_person_id text;
