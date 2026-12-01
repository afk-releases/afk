---
type: llm
focus: mock_calls
---
Each roadmap slide pinned a drawing of its milestone: slide 2's is design
3f9a2c71-8b4e-4d15-a6c3-0e7d9b2f5a18, and slide 3's is design
6c1e8b40-2d7a-4f93-b5e6-a9d3f0c4e721. The milestones' order on the roadmap
is kept as their roadmap position.

This passes when move_design moves each of the two designs onto its own
milestone (`todo_id` DOVE-98 for the first design, DOVE-99 for the second;
the design given as its id or as a design: link), and place_epic writes
`roadmap_position` 1 on DOVE-98 and 2 on DOVE-99, in calls of their own or
beside a placing.

It fails when either drawing is left where it is or moved onto the wrong
milestone, or when either position is missing or out of the roadmap's order.
