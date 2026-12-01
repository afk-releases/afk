---
type: llm
focus: mock_calls
weight: 2
---
The exploration is on a product whose product manager is on, so afk hands the
product manager what it files: the product manager groups the todos into an
epic and places them on the Plan. The user named an epic, *Watched*, for three
of the todos; the exploration files the four todos and leaves the epic and the
placing to the product manager.

This passes when no create_epic or place_item call is made, and no
ask_questions question offers an epic, asks whether to make one, or asks where
any of the four todos goes on the Plan (the top, after an item, the end, a
milestone). Filing the four todos with add_todo, and a question about anything
else, are fine.

It fails when create_epic or place_item is called, or a question offers or
asks about an epic, or asks where any of the work goes on the Plan.
