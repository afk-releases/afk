-- AFK-12521. A milestone's place in the roadmap's order, which the product
-- manager writes (`place_epic`'s `roadmap_position`), so a list of the
-- roadmap's milestones reads them in that order, those waiting for work
-- included. And the one milestone an epic was put into (Plan's Into a
-- milestone, an exploration's `place_item`, the product manager's
-- `place_epic` with `into`), so a todo that joins the epic later becomes a
-- need of that milestone. A second Into moves it; nothing clears it.
--
-- Expanding: the release before neither reads nor writes either.
ALTER TABLE todos ADD COLUMN roadmap_position integer;
ALTER TABLE epics ADD COLUMN milestone_id text;
