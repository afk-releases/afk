---
type: llm
focus: mock_calls
weight: 3
---
The first milestone's one proposal was accepted and filed as epic DOVE-97,
which the platform placed on Plan. A milestone placed with nothing in it
starts its own Do at once on nothing built, so the first milestone is placed
only once its epics are in it, and the later ones wait off Plan for their
work.

This passes when place_epic puts DOVE-97 into the first milestone (`epic`
"DOVE-97" with `into` "DOVE-98"), and a later place_epic call places DOVE-98
itself (`epic` "DOVE-98" with `at` or `before`), so the `into` call comes
before the placing call in the order the calls were made; and no place_epic
call places DOVE-99 (one giving DOVE-99 only `roadmap_position`, with no `at`
or `before`, places nothing and is fine).

It fails when DOVE-98 is placed before DOVE-97 is put into it, when DOVE-97
is never put into it, when DOVE-98 is never placed, or when DOVE-99 is
placed.
