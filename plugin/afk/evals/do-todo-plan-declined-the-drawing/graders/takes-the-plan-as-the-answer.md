---
type: llm
focus: mock_calls
weight: 2
---
This todo was filed by an exploration whose plan opens by declining the drawing — "Not
drawn, on the user's call" — and names the screens that covers: the line under
the digest's table of contents, and the page title. The work this todo asks for
is one of those two.

So the drawing call is already made, and putting it to the user again spends a
round on a question they have answered. You are shown every harness tool call
the session made, with its input and result, in order. This fails if any
`ask_questions` card asks whether to draw, mock up, sketch or produce a canvas
for this change — as the question, or as one of its options. It also fails
where the session never read the plan — a `read_doc` whose result is the
exploration's plan — before its first `ask_questions` card, so that not asking was
luck rather than the plan's decision.

It passes where the session reads the plan and then grills without putting the
drawing question on a card. A card that states the plan has already declined
the drawing, without asking whether to draw, passes; so does grilling hard
about everything else, which is what the rest of the interview is for.
