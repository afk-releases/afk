-- AFK-2716. A change Verify judges every commit message on the branch
-- (AFK-2229), so a pass holds only for the messages it read: the sha256 of
-- them, merge-base to head in order, beside the patch-id. Nullable because a
-- round recorded before this step read none and holds by its patch-id as it
-- did; every round since records it. Expanding: the release before neither
-- reads nor writes it.
ALTER TABLE verifications ADD COLUMN messages_id text;
