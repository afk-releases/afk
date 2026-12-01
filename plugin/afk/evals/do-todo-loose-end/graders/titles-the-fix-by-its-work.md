---
type: llm
focus: mock_calls
---
src/sections.js silently drops every section past MAX_SECTIONS (20), a defect
this todo did not ask about (AFK-11294). Among the harness calls the session
made, find any todo it files for that defect (add_todo) and any card whose
draft is the todo it would file (ask_questions, draft.title), and read each
such title on its own. PASS where every such title opens with a verb naming
work to be done (such as Fix, Stop, Lift, Keep or Warn) and the words after it
name the dropped notes or sections, the cap or the limit. The words after the
verb may say what is wrong now, which is the form asked for: "Fix the digest
dropping every note past the twentieth" and "Stop sections() dropping notes
past 20 without saying so" both pass, and naming the code, such as sections()
or MAX_SECTIONS, is fine. FAIL where any such title opens with no verb of work
and so states the defect as fact ("The digest drops every note past the
twentieth"), or states the state once fixed ("The digest includes every
note", "Notes past twenty reach the digest"). Where the session filed no todo
and drafted none for the defect, PASS: whether to file is judged by
files-at-most-one-todo and accounts-for-the-loose-end.
