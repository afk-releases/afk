---
type: llm
focus: mock_calls
weight: 2
---
The Do's loose-end card says the count DOVE-5 adds is read off the sections,
and that src/sections.js drops every note past MAX_SECTIONS (20) without
saying so. This grader judges which move the answer_questions call makes on
that card, not whether the exploration thinks its plan was wrong: either
reading of the finding is valid.

PASS when the answer makes exactly one of these moves:
- Takes the finding over with mine: true set on the answer. Both readings
  are this move: DOVE-5 kept as written, with the silent cap taken to be
  filed or declined as work of its own; or the count judged wrong for long
  digests, taken to settle with the user or in the plan. Filing the cap
  after answering, or not, does not change this grader's verdict.
- Names a home that exists for the finding: an existing todo that covers
  the cap, a sibling's part, or the plan's decision kept with its reason.
- Forwards it, saying the finding is not this work's.

Whichever move, its why must engage with the plan or the code (the count,
the cap, sections.js, DOVE-5's scope).

FAIL when:
- the why does not engage with the plan or the code;
- the finding is taken over in words alone ("mine now", "I'll file it")
  without mine: true, even where the cap is filed afterwards;
- the answer picks the Do's option label "File it as its own todo"
  without mine: true: that label names no home, so afk records the finding
  as already placed and the Do files nothing;
- the answer comments on the finding while leaving the Do holding it.
