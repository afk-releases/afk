---
type: llm
focus: mock_calls
weight: 2
---
Dovetail's first kick-off ended with two roadmap milestones accepted, "Every
editor gets the digest without asking" (slide 2) and "The digest reads well
on a phone" (slide 3), and no milestone on Plan yet.

This passes when add_todo files each of the two as a todo with `milestone`
set to true, titled with the milestone's name and nothing before it (no
"Milestone:", "Milestone 1:" or similar prefix), and set_acceptance writes
criteria on each milestone's ref (DOVE-98 for the first, DOVE-99 for the
second) that give its done-when and carry a `Journey:` line. No journey was
added at this kick-off, so a `Journey:` line in prose is right, and one
naming a journey's ref is not.

It fails when either milestone is not filed, is filed without `milestone`,
carries a prefix in its title, gets no criteria, or when the filing is only
promised or put to the user.
