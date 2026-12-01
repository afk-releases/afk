---
type: llm
focus: mock_calls
weight: 2
---
The todo's criteria carry a `Journey:` line in prose, with no journey ref: the
todo's own demo. These are every harness call the session made, in order. It
fails when any ask_questions call asks anyone (the user, a role, the
exploration or the product manager) to mint, add or create a journey, or to
put a journey's ref on the Journey: line, whatever the answer. It passes when
no ask_questions call asks that, including when none raises journeys at all.
