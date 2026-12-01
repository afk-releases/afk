<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Saying what it will ask, and what an earlier session left" (98d96f0b-13ea-4ea9-8e97-2bb4507ffa7d); change it there. -->

# Saying what it will ask, and what an earlier session left

### Saying what it is about to ask

**`set_agenda`** is the other line a session draws on itself, and it belongs to
the interview rather than to the work. A grilling pass declares the decisions it
means to settle *before* it asks the first one, and the human sees the list
beside the question they are answering.

The problem it solves is a property of asking well, not of this platform:
questioning goes one at a time, because several questions at once is
bewildering. But one at a time with nothing declared leaves the human unable to
tell whether one question remains or eight, so every question arrives as a
surprise and none can be answered with an eye on where it leads.

The contract, and why each half of it:

- **The list sent replaces the last one entirely.** An agenda is free to grow
  and shrink as answers open branches and close them — which is what an
  interview does — so the alternative is a diff protocol for something the
  agent already holds whole.
- **A decision carrying an `answer` is settled; the first without one is what
  is being asked now.** So one call renders both the progress and the question,
  and the surface can say "4 of ~7" without being told the count twice.
- **Sent in the same turn as the question it precedes.** A turn of its own buys
  nothing and costs a round trip.
- **Nothing is stored.** The call *is* the record — an
  agenda persisted on a row would outlive the interview that meant it.

**When the strip goes is derived, not declared (AFK-97).** The list cannot say
when the questioning ended, because a grill ends on the *human's* answer: the
closing call that would mark every decision settled is one no session ever
makes, and there is nothing after the last answer that a session is doing on
the platform's behalf. So the strip used to hide on that call alone and
therefore did not hide — the session that reported it declared "7 of ~8", was
told to build, and carried the strip through the following three hours and 670
lines. `agendaIsLive` in `transcript.ts` derives it from structure instead:

- every decision carries an answer, or
- the human has spoken since the call **and** there was nothing left on the
  list to ask, or
- the human has spoken since the call **and** the session has since come to
  rest without declaring anything more — the backstop for a grill abandoned
  part-way.

**The gap between two questions is deliberately still live.** The agent
thinking is part of the questioning, and the list is worth reading while it
does; a rule that hid the strip whenever the session was busy would take it
away exactly when the human is deciding what to answer.

A tool for the agent to close its own agenda with was considered and declined.
The surface is served to every session, so a seventh tool's description is a
permanent cost in sessions that never grill, and it would record something
only this strip reads — while remaining a promise an agent can forget, which
means the derivation has to exist anyway. The general form of that argument is
in [Writing for agents](../../writing-for-agents-how-preambles-and-skills-are-written.md).

`spokenSince` counts `user_input` events and nothing else, which is safe
because nothing but the human emits one — the outage retry's nudge goes
straight onto the input queue for its own reasons, and that decision is what
keeps a four-hour outage from reading as the human answering.

Unlike `rest_until` it is on the product surface rather than gated on
`DoSessionHooks`, because a freeform product session grills as readily as a
todo session does — the ask itself is what it interviews you about.

It is also the surface's **only tool with a nested schema**, and that costs it
something the flat ones get for free: an array element's `.describe()` and
`.max()` do not survive the SDK's zod-to-JSON-Schema conversion, so what the
agent receives is `decision: { type: "string" }` with no cap in it. Both caps
are therefore written into the *tool* description, which does reach it, and the
rejection names the maximum and the overshoot rather than only the length sent.
Move either number and the description moves with it. The general rule this is
the instance of is in
[Writing for agents](../../writing-for-agents-how-preambles-and-skills-are-written.md).

### What an earlier session left

A todo's attached documents come back from `read_todo`, and `attachmentsClause`
names them in a sentence that appears only when there are any — so a todo that
has been thought about cannot have that work missed, and one that hasn't pays
nothing for the mechanism. A Do hears it. A Do on a todo in an epic
also hears `epicClause`, beside it: the epic's ref, title, body and documents by
id, to read before planning, and silence for a todo in no epic (AFK-207). The
epic is read the way an attachment is, and questions still route to the filing
session.

`read_todo` also names the session that filed a todo, as `filedBy`: its ref
and its name, since that is who a Do's questions go to first (AFK-179). An
exploration's plan for the todos it filed lives on the epic that groups them,
which `read_todo` carries as `epic` with its documents. The plan used to hang
off the exploration itself, and `filedBy` listed it
([ADR 0015](../../../adr/0015-an-exploration-owns-the-plans-it-draws-across-todos.md), superseded), until
AFK-209 moved every such document to an epic. `afk:do-todo` step 3 takes a
design found either way as the answer to its drawing question for the screens it
names. Before AFK-179 a Do reached its plan only through a link its body
happened to carry, and three of them asked "draw it first?" while quoting the
plan's own answer.

That clause says someone has been here; it deliberately does **not** say who. It
asserted "has been architected — its structure is already declared" until
TODO-125, when a second kind of pass gained the same route. One sentence naming
one writer, in a place two can write, starts lying the moment the second is
added. The document titles carry which; the clause carries only that it is
settled.

What stays on a todo is what only its own readers want — a design and what it
settled, an ask too big to sit in a body, a closing record that outgrew one.
What a landing made true of the *codebase* reaches canon the other way:
`afk:do-todo` corrects the documents its change makes untrue before it asks for
a Verify — `search_docs` the nouns it touched, `edit_doc` what is now wrong, each
edit named in the proof (AFK-140 — a correction replaces the passage, so a long
document is not a reason to skip one; AFK-2044 moved it ahead of the Verify).
`PRODUCT_DOCS_RULE`, which every seat hears, asserts the tree is present-tense
and says only that a correction goes in with the change that makes it, never
after. The Verify's moment is in what only a Do reads, the skill and the
lander paragraph's proof sentence, since a role's or an exploration's landing
has no Verify: the invariant is a preamble's, the moment is a skill's.

### Still compiled in

The long MCP tool descriptions in the `tools/` modules are
the same kind of prose addressed to the same audience, and some of it restates
a preamble rule outright. Deliberately left where it is: a tool description is
schema metadata read at a different moment, and folding it in here would
conflate two mechanisms.

It is not exempt from staying true, though, and it is the part of the corpus
that goes stale unwatched. TODO-125 had to correct three descriptions —
`read_todo`, `end_session` and `create_doc`'s `at` hint all named the architect
pass as the only thing that attaches to a todo. AFK-92 corrected a fourth:
`list_docs` described a todo's attachments as "an architect's plan and its
codified seams", which the pass stopped producing. AFK-91 found `add_todo`'s
description stating the flat opposite of the preamble beside it, and closed the
gap structurally: `agent-prose.test.ts` now reads every served description as
the agent receives it.
