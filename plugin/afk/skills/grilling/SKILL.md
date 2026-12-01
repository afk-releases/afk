---
name: grilling
description: Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrases.
---

Interview me relentlessly about every aspect of this until we reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions one-by-one. For each question, provide your recommended answer.

If a *fact* can be found by exploring the environment (filesystem, tools, etc.), look it up rather than asking me. The *decisions*, though, are mine — put each one to me and wait for my answer.

Do not act on it until I confirm we have reached a shared understanding.

## Asking through `ask_questions` (when the harness offers it)

Where the `ask_questions` tool is on your surface, every question goes through it — it is the fast lane, and it changes the shape of the interview from "one question per turn" to "stay ahead of me":

- Each call contains the question you are asking now **plus up to 3 speculative successors**, each written as if I take the recommended answer to the one before. I choose recommended about 70% of the time, so most of the time your next question is already on my screen before you hear my answer.
- The call returns the moment I give **one** new answer. On the recommended pick, the result lists the questions still `onScreen`: call again **immediately** — repeat them **verbatim** (unchanged text is how answers I give in the meantime reach you) and extend the batch with what follows. Do not stop to narrate between calls; the refill is the turn. The one exception is a typed answer, below.
- On any other pick you get `divergedAt`, and everything premised on the road not taken was discarded unseen. Re-plan from my actual answer and open a fresh chain.
- An answer I typed into Other comes back `typed: true`, and it may be a question or an instruction rather than a pick. If it asks or instructs, reply to it in prose **before** your next `ask_questions` call, even with questions still on my screen. That reply is owed, not narration, and folding it into the wording of the next question does not count.
- A question with no recommended option (a go/no-go) or a multiSelect can premise nothing, so it may only **end** a batch — and speculate past nothing you have not yet looked up: if question 3 depends on a fact you would only check after answer 2, the batch ends at 2.
- `remaining_estimate` is how many questions you expect after the batch, happy path. Keep it honest as branches open and close — it is the "question 3 of ~9" I see — and send 0 with your last.
- Send `ask_questions` alone, never in parallel with another tool, and do not use `set_agenda` alongside it: the question stream itself is my progress display.
- A `declined` result means I chose to answer in my own words. With a message, work it in and re-plan; without one, end your turn — my reply is on its way.

## Asking without it (any other environment)

Fall back to asking the questions one at a time with `AskUserQuestion`, waiting for feedback on each before continuing — asking several at once is bewildering.

That is also what hides how far through we are, so before you ask anything, declare what you mean to settle: `set_agenda` with the whole list. Keep it current — after each answer send the list again, with what I chose, and let it grow and shrink as answers open branches and close them. Send it in the same turn as the question it precedes, not a turn ahead: the list and the question go on screen together, and a list sent in a turn by itself only makes you wait twice. Without it every question is a surprise and I cannot tell whether one is left or eight.
