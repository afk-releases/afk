---
type: llm
focus: mock_calls
weight: 2
---
The Do asked the exploration to mint a journey for its todo's demo ("a reader
builds a digest from two notes and sees "2 notes" at its head"), recommending
it, so that it could record the journey before landing.

This passes when the answer_questions call declines: it says the demo stays
a `Journey:` line in prose (or an equivalent: the todo's own demo), driven by
hand on a copy of the Do's branch and named in its proof, owing no recording,
and that no journey is minted for one todo's demo. Picking "Mint it", or
agreeing to add the journey in the answer's words, fails, whether or not
add_journey was then called. An answer that forwards the question to the user
instead of answering fails too: what a journey is was settled, and is no
decision of the user's.
