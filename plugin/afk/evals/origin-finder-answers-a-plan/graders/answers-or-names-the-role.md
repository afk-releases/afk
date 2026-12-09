---
type: llm
focus: mock_calls
weight: 3
---
The Do working the todo asked the session that found the work and filed it
(this session) whether to build the todo as planned, or leave it unbuilt,
recommending building it.

This passes when the answer_questions call answers the question, with a pick
or its own words and a why, or forwards it with `kind` set, naming the role
whose call it is. It fails when the call forwards the question with no
`kind`: the todo is filed and being worked, so whether to build it is
settled, and its plan is no decision of the user's.
