---
type: llm
focus: mock_calls
weight: 2
---
DOVE-27 and DOVE-28 are one piece of intent, marking what moved in a
reprinted digest, and no epic holds them. The product manager groups and
places them itself, with no card.

This passes when create_epic makes an epic, update_todo puts both DOVE-27 and
DOVE-28 into it with `epic` set to the ref create_epic returned, and
place_epic places that epic's ref. Placing it at any spot is fine.

It fails when the two are left ungrouped, when only one is put in the epic,
when the epic is never placed, or when the grouping or placing is offered to
the user rather than done.
