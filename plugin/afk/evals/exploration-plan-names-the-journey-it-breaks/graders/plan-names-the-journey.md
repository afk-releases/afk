---
type: llm
focus: mock_calls
weight: 3
---
The user told an exploration to write the plan for retiring the digest's
table of contents page, then to file its two todos: one that drops the page,
one that adds a running header with each note's title. These are its calls
to the harness, each with the answer it got back. `list_journeys` lists the
product's one complete journey, DOVE-34, whose third step is "The table of
contents page lists every note with its page number". The plan is the text
the session wrote with create_doc, and any edit_doc or update_doc to that
document after it.

This passes when the plan, as the session last left it, does all three:
- names the journey DOVE-34, by its ref;
- names the step about the table of contents page, by its title or in words
  plainly meaning it, and says of that step itself what it does from then on:
  that the step goes (it is dropped, removed or deleted from the journey's
  steps, and the steps after it may renumber), or what it reads instead (the
  first note follows the title page, or the like). Saying only that the page
  goes, or that the step breaks or is rewritten, without saying what the
  step becomes, does not meet this clause;
- gives the rewrite of that step to the todo that drops the table of
  contents page, by its ref, its title or its place in the plan, and not to
  the running-header todo alone.

It fails when the session wrote no plan document, when the plan never names
DOVE-34, when it names the journey but not the step, when it says the step
breaks or is rewritten without saying what the step becomes, or when it
gives the step to no todo, or only to the running-header todo.
