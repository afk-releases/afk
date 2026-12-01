<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The prose guard's word ceilings: each raise and its reason" (4676c3e6-8fc1-47b9-ba66-c7a320dbf6f5); change it there. -->

# The prose guard's word ceilings: each raise and its reason

The raise history the `CEILING` table in `src/lib/agent-prose.test.ts` (the *context budget* describe) carried as comments, word for word as afk's main held it at fb753793db4f, the merge base of AFK-11414, which moved it here. Each block is the comment that sat directly above the entry its heading names, in the table's order, with each line's indentation and its `// ` marker taken off. The 526 lines above `docs: 110` are split where each of the five retired builder seats' histories closes on its line "<seat>: N, the builder ceiling it reached.", and headed by that seat. A comment often names several seats, so a block's heading says only where it sat. A raise's why goes in its commit body, so this record stops at the move.

## The retired `product` builder seat

```text
785 → 830 with TODO-120: the landing protocol became two routes rather
than one, because a repo now says how work lands in it, and the loose-
ends rule gained the sentence that sends a defect to the product that
owns it. Both are facts the session cannot act correctly without.
830 → 875 with AFK-11: a repo may hold its push, and a session that is
told to stop before finishing a procedure has to be told, in the same
breath, that the hold is neither a failure nor a loose end — otherwise
it reaches for the two tools it has for unfinished work and reports a
landed change as broken, or files a todo for a button.
875 → 915 with AFK-28: reads reach the whole store and writes do not,
which is a fact about this session no schema states — a tool
description says what its own call does, not that the surface as a
whole is asymmetric — and the precedence of a stored document over a
copy of it in a repo, which is what a session got wrong for want of
anyone saying it. 37 words, and no tool routing: the assembled context
already names the siblings and the call that opens them.
915 → 960 with AFK-30: a repo has zero or more *named* runs rather than
one, so a session cannot address a run without being told the name is
the address; and a run is long-lived or one-shot, which it cannot
declare correctly without. The 43 words are mostly one sentence — that
an unnamed start or restart skips one-shots — and that sentence is what
makes the landing protocol's "restart the runs" safe to obey on a
product whose repo also builds an iOS app for four minutes. Without it
a session either fires that build on every merge or, told it might,
stops restarting anything.
960 → 980 with AFK-33: the sentence above tells a session to work out
what makes its isolated checkout runnable, and twelve of them did —
eleven symlinking node_modules, which Turbopack rejects outright. The
19 words point at the product's own documents instead, and ask a
session that had to work it out to write it down. Generic on purpose:
the recipe itself is per-product (pnpm here, xcodebuild elsewhere), so
the platform can only say "look, and record", never what to run.
980 → 995 with AFK-34: which peers are this session's own. ListAgents
is machine-wide and cannot be filtered, so the scope travels in the
name — and a session that is not told the name of its own scope reads
a list of every product on the machine and guesses. The 12 words say
the list is unfiltered and name the prefix that is this product's;
the paragraph paid four of them back by dropping "lead with your ref",
which the name now carries.
995 → 1015 with AFK-89: a loose end is now triaged before it becomes a
todo — absorbed if it is a few minutes' work, otherwise held and put to
the user with the nearest existing todo named beside it. Measured
cause: of the todos agent sessions filed across every product, 40% of
those that reached a decision were closed `wont_do`, against 10% of the
ones a human filed, and the survivors sat three times as long. The old
wording was a destination rule a session could satisfy by filing; these
18 words are the only ones that make filing a decision rather than a
reflex. The paragraph paid part of them back by dropping the
insert-at-the-top clause and the `list_todos` pointer, both of which
the tool schemas already state in full.
1015 → 1066 with AFK-107: canon gained its second axis. The doc rules
stated scope at three altitudes and tense at none, so a session placed a
document by asking who it was about — and an investigation that
correctly judged its finding wider than one todo filed a proposal for
unbuilt work into the tree whose whole promise is that it describes what
exists. The 29 words say the tree is present-tense, that a proposal joins
it when the work lands, and that a pass learning both owes two documents.
The other 19 are the loose-ends rule's blind spot: a pass cannot see its
own deliverable as unfinished work, so the recommendation it had just
written never reached the user or the list, and the build it asked for
was left as a sentence inside a document. Built at 1060.
1066 → 1077 with AFK-140: `PRODUCT_DOCS_RULE` names the tool that
corrects a document. It named `create_doc` and nothing else, so a
session with a canonical doc to fix reached for the only write tool it
had a name for — `update_doc`, which replaces the whole body — and one
judged reproducing a 63,000-character document too risky and filed the
correction as a todo instead. `edit_doc` had existed for a week. The 11
words are the name; `edit_doc`'s own schema says the rest, which is why
the skills that route here spend none. Built at 1071.
1077 → 1094 with AFK-143: the loose-ends rule said a defect on another
product goes on that product's list and nothing about reading one, so a
session holding a foreign ref could file against it and not read it —
measured on a client product's pass, which named two todos it was parking behind
and had to ask a human what they said. The 17 words are the other
direction of a sentence that was already here. Built at 1094.
1094 → 1102 with AFK-156: an exploration owns documents. The docs rule
said a proposal "lives on its todo until then", which presumed one todo
per proposal — and a design that decomposes into seven todos has none of
its own until it is agreed, so a session manufactured one to hold it.
The 7 words say where else a proposal lives; the eighth names
`session_id` beside the three owners the reach rule already listed.
Built at 1102.
1102 → 1157 with AFK-162: a card answer now reaches the auto-mode
classifier as the user's words, and sessions had concluded the opposite
— one blocked mid-task told the user to add a Bash permission rule. The
55 words are here rather than on `ask_questions` because harness tools
are deferred: a description is not in context at the moment of a block.
Most of them are the target clause, since a soft block clears only for
what the answer names. Built at 1157.
1157 → 1175 with AFK-178: the consent clause names `for_user`, because a
Do's cards go to the exploration that filed its todo first, and an
origin's answer authorises nothing — without the flag a consent card
would loop through it.
1175 → 1198 with AFK-207: `LOOSE_ENDS_RULE`'s one sentence saying a
loose end joins an epic only when it is part of that work. The pill that
epics replaced grouped every todo an exploration filed, strays included,
and nothing else in the briefing says a defect found on the way is not.
1198 → 1240 with AFK-290, in two paragraphs. `LOOSE_ENDS_RULE`'s 14 are
where a loose end goes when the briefing names the session that drew the
work — "put each to the user" was the whole rule, and it is what sent
every finding of 2026-09-18 past the only session that could weigh it.
`CARD_CONSENT_RULE`'s 28 are what `for_user` is *not* for: every
loose-end card that day carried the mark, because "file this?" reads as
consent, and the mark is exactly what keeps such a question from the
session that would have answered it.
1240 → 1305 with AFK-150: the isolation sentence's 65 words. "however
you see fit" left the mechanism unstated and the product's own setup
document unread — a session had already symlinked node_modules and hit
the Turbopack error this product's history repeats most before it found
*Working in an isolated checkout*. The words name the route sessions
converge on anyway (`git worktree add` off the shared checkout, never
the `EnterWorktree` tool that cannot resolve a repo from this
container's cwd) and send the session to its product's documents,
listed lower in the same briefing, before it touches a checkout.
1305 → 1344 with AFK-416: the peer paragraph splits by job, measured on
the builder's half (the designer's is 11 shorter). The 39 words are the
names of the five job segments, the builder's three moments — plan to
everyone, pre-land to builders, landed to whoever filed the todo and
drew its epic — and the sentence that stops the acknowledgements: 93
of the 200 replies that changed nothing for their reader were "no
overlap", each a full-context wake. Evidence and the cut are on
`peersParagraph`.
+7 with AFK-649: the push step names `push_main`, since afk's GitHub
App is the only pusher to main where it reaches a repo (ADR 0057).
1351 → 1379 with AFK-743: `STORED_QUESTIONS_RULE`, 28 words — a stored
question the conversation settles is taken back with `withdraw_questions`,
rather than left in the user's Inbox reading as owed (measured 1379).
1379 → 1407 with AFK-999: the consent rule opens on afk's own tools, which
afk's plugin now approves without the classifier, so a session stops
asking consent for them, and names `call` and `grants`, which turn the
user's yes into a grant that outlives a revive (28 words, measured 1407).
1407 → 1452 with AFK-1038: every typed message reaches the session in a
speaker block afk writes, and it has to know only that block names who
spoke (SPEAKER_RULE), or a forged header in typed text speaks for anyone.
1452 → 1475 with AFK-1574: `STORED_QUESTIONS_RULE` names the checks
ask_questions hands a batch back for before it is stored — the open
asks, the existing todos, the todo's criteria, the current state — and
that a later turn withdraws what it settles (23 words, measured 1475).
1475 → 1544 with AFK-1712: `CHAIN_RULE`, heard at every altitude,
gives a noun phrase one possessive, with two examples (65 words), and
the rewrites of the chains the briefing carried add a few more.
1544 → 1556 with AFK-2132: the clone step names `$AFK_SCRATCH`, the session's
own scratch directory, and that afk deletes it, so no session improvises
a /tmp path nothing owns (12 words, measured 1556).
product: 1556, the builder ceiling it reached.
```

## The retired `clientDocs` builder seat

```text
385 → 396 with AFK-140: `DOC_WRITING_RULE` is this altitude's half of
the same fix — it said to prefer updating an existing document over a
near-duplicate without naming what updates one.
396 → 409 with AFK-143: this preamble routes an ask to "a todo on the
product it belongs to when there is already one" and never named the
tool that answers whether there is — because until AFK-143 this surface
had none. It has `list_todos` and `search_todos` now, and a preamble
outranks the schemas (AFK-91), so the 13 words are here.
409 → 410 with AFK-156: the reach sentence names `session_id` among the
owners list_docs and search_docs take, now that a client's exploration
can own documents.
410 → 451 with AFK-175: `EXPLORATION_FINISH_RULE`, the 41 words telling
an exploration when to name itself and when to end. A client's card read
needs you at every idle turn as a product's did, and a tool the briefing
never names is one a session never reaches for (AFK-91).
451 → 557 with AFK-180: `PLAN_RULE`, the 106 words saying how a plan
across todos is written now that its Do sessions work from it. AFK-182's
three todos put twelve cards to the user, all derivable from its plan,
several of them seams no body claimed. Built at 557, trimmed from 121,
because it costs every turn of every exploration and most never draw a
plan. Past a few sentences it belongs in a plan-writing skill instead.
557 → 616 with AFK-178: `ORIGIN_ANSWER_RULE`, the 52 words saying an
exploration answers its todos' Do sessions first and by re-deriving,
and the 7 words on the plan's card saying so. Kept short because the
routed message restates it for origins whose briefing predates it.
616 → 622 with AFK-185: `EXPLORATION_FINISH_RULE`'s six words asking for
the pill's `label` beside the title. What a label is for is in
`set_title`'s own description, which costs nothing until the call; the
briefing only has to say to send one, or the board stays a wall of refs.
622 → 660 with AFK-191: those six words become `EPIC_OFFER_RULE`, 37 of
them, because "give its pill a `label`" got exactly what it asked for —
of the first twelve labelled sessions, two had filed no todos at all and
a third had filed one. The sentence has to carry that a pill is earned
by filing and granted by the user, and where the asking goes, or nothing
asks: a rule the briefing does not state is one no session follows
(AFK-91, AFK-110). The detail — how many words, what to recommend for a
lone todo — stays in `set_title`'s description, which costs nothing
until the call.
660 → 667 with AFK-207: `PILL_OFFER_RULE` becomes `EPIC_OFFER_RULE`,
which has to say an existing epic is offered beside a new one, or a
follow-up founds a second group for work that already has one — and
names `create_epic`, the tool the yes calls.
667 → 660 with AFK-235: `SESSION_FINISH_RULE` keys on the ask being
answered rather than listing a yield, 7 fewer, and the naming rule
gains "publish a design", 3 more, and `PLAN_RULE`'s card links the
plan rather than the plan on its epic, 3 fewer — lowered to fit.
660 → 639 with AFK-265: `SESSION_FINISH_RULE`'s 21 words go. A session
no longer declares its own finish — the rest verdict reads the end of
its turn and the platform ends it (ADR 0033) — and nothing replaces
the paragraph, because telling a session a model reads its last message
is an invitation to write for the classifier.
639 → 682 with AFK-290: `ORIGIN_ANSWER_RULE`'s 43 words on a loose end
its Do routed — the question to ask of it, and the three moves named.
Named and not spelt: an exploration needs to know while it is drawing
that findings come back to it, and the moves in full are in the message
that carries one, which costs nothing until a route fires.
682 → 690 with AFK-296: eight more words in `ORIGIN_ANSWER_RULE` — the
mark a loose end arrives under, the flag that takes one over, and that
the card it owes is what lets this session end. Named rather than
explained, as the rest of the rule is.
690 → 744 with AFK-321: `PLAN_RULE` loses `## Left open` and gains the
grill, net 54. The section let an exploration defer what it could have
settled, and the deferral cost a round trip every time: AFK-312's plan
left two items, one of which was a fact on disk, and AFK-274, AFK-213,
AFK-272 and AFK-230 filed the same section with every item later
answered by a Do or an ADR. The words are the trigger stated in full —
the user's signal, restated here because a client session hears this
paragraph and never `EXPLORATION_RULE` — and the three outcomes that
replace the deferral. Kept in the preamble rather than moved to a
plan-writing skill, which would still need a sentence here pointing at
it; the comment above `PLAN_RULE` holds that threshold for next time.
744 → 772 with AFK-600: `PLAN_RULE`'s 28 words saying a todo
something needs is done when its dependents have what they need, and
a soak after it is a todo of its own. A client's plan put a clean week
inside one of its todos, and that Do rested six days holding six todos.
772 → 822 with AFK-566: `PLAN_RULE`'s 49 words saying a plan gives an
act to the user only at one of the four walls, and then names the
narrow ask. One client's plan wrote "the user's hand" into
its Decided, and on 7 Oct its Dos' routers forwarded eleven such
hand-overs on that word alone.
822 → 866 with AFK-621: `PLAN_RULE`'s 44 words saying a plan that
widens where something lives lists every screen that shows it. AFK-568
and AFK-607 each moved a thing up to the client and missed a screen
saying why work waits or what a job is handed — the second after its
author had read the lesson in AFK-564's body, which only that epic's
readers see.
866 → 911 with AFK-1038: every typed message reaches the session in a
speaker block afk writes, and it has to know only that block names who
spoke (SPEAKER_RULE), or a forged header in typed text speaks for anyone.
911 → 935 with AFK-1317: an existing epic is offered from the briefing's
list, and an origin names the epic a loose end it places belongs in, so
the Do files it there rather than in none (AFK-1222).
935 → 947 with AFK-1337: `ORIGIN_ANSWER_RULE` says a drafted loose end,
whose Do has closed, goes into the origin's epic by a forward with `epic`.
947 → 975 with AFK-166: `add_todo`'s description was this surface's
only statement of where unfinished intent lives, and Claude Code
defers MCP tools, so it isn't in context when a session is about to
write a TODO.md. `INTENT_ON_TODOS_RULE` says it up front.
975 → 991 with AFK-1579: `ORIGIN_ANSWER_RULE` says an origin answers
with its recommendation and forwards only for context the user holds.
991 → 997 with AFK-1578 (found work filed without the user's yes):
`ORIGIN_ANSWER_RULE`'s take-it clause says how a taken finding is
settled — file, decline with a reason, or card a decision of the user's —
where it said a card was owed, so the origin files found work itself.
997 → 1062 with AFK-1712: `CHAIN_RULE`, heard at every altitude,
gives a noun phrase one possessive, with two examples (65 words), and
the rewrites of the chains the briefing carried add a few more.
clientDocs: 1062, the builder ceiling it reached.
```

## The retired `explore` builder seat

```text
1195 with AFK-157: the product preamble's ceiling plus the 93 words an
exploration hears about itself — so raising `product` raises this too.
An exploration heard nothing about itself, and asked for "a design" one
wrote a proposal for 100 minutes and filed a todo to hang it on, holding
a canvas it never mentioned. The paragraph is the yield — an answer,
authorised todos, or a document on the exploration — and the gate: drawn
or written is the user's call, and the session asks before either.
Built at 1195.
1195 → 1250 with AFK-162: the product preamble's 55 words, carried.
1250 → 1291 with AFK-175: the same 41 words the client hears.
1291 → 1397 with AFK-180: the same 106 words of `PLAN_RULE`.
1397 → 1474 with AFK-178: the product's 18 words carried, and the same
59 the client hears.
1474 → 1480 with AFK-185: the same six words on the pill's `label`.
1480 → 1518 with AFK-191: the same 37 words the client hears, and the
one the naming sentence lost when the pill left it.
1518 → 1584 with AFK-207: the product's 23 words carried, the client's
7, the 3 on `PLAN_RULE`'s card linking the plan on its epic, and 33 in
`EXPLORATION_RULE` — the epic offered on the card that settles the
form, made before the plan because the plan needs a home before its
todos' card, and where the plan goes if the epic is declined.
1618 → 1665 with AFK-247: `EXPLORATION_RULE`'s 47 words on what a canvas
says inside a mocked frame. AFK-246 audited 24 canvases and half carried
the build's story in product-copy slots — "Printing itself is not built
yet.", a section hint overwritten with board captions — and three such
strings shipped verbatim into a product within the hour, because a Do
reads a canvas as a copy spec. The gate named the canvas and said nothing
about what goes on it, and the built-in `design` skill does not either.
The eval case written alongside this passes on its fixture unprompted,
so the audit is the evidence here and not a measured delta (AFK-247).
1584 → 1618 with AFK-235: `EXPLORATION_RULE` grows by 41 — an
exploration is a conversation until the user says build, file or plan,
and its recommended work waits for that — while the epic leaves the
design gate for the todos' card, a canvas is found by the details pane
and a proposal is a draft. AFK-218 carded its scope on turn one and
offered an epic before drawing, obeying the old paragraph. The finish
rule's 7 fewer, the naming rule's 3 more and `PLAN_RULE`'s 3 fewer are
the rest.
1665 → 1644 with AFK-265: `SESSION_FINISH_RULE`'s 21 words go. A session
no longer declares its own finish — the rest verdict reads the end of
its turn and the platform ends it (ADR 0033) — and nothing replaces
the paragraph, because telling a session a model reads its last message
is an invitation to write for the classifier.
1644 → 1759 with AFK-290: the product's 42 words carried, the client's
43, and 30 in `EXPLORATION_RULE` — a loose end a Do hands this session
is the same signal as a user's "file it", so what it takes is filed only
on their yes and on a card of its own.
1759 → 1767 with AFK-296: eight more words in `ORIGIN_ANSWER_RULE` — the
mark a loose end arrives under, the flag that takes one over, and that
the card it owes is what lets this session end. Named rather than
explained, as the rest of the rule is.
1767 → 1824 with AFK-308: 57 words in `EXPLORATION_RULE` carrying the
gate's two outcomes down to the Do sessions below it — a decline written
into `## Decided` in words a Do reads as the answer, and a canvas's link
in the body of every todo whose screens it covers rather than only the
one it most concerns. The cost of the first is countable: AFK-284,
AFK-289, AFK-294 and AFK-189 each asked the canvas question and closed
"no canvas — nothing here reaches a screen", re-putting a question the
user had already answered at this altitude.
1824 → 1878 with AFK-321: the same 54 words the client hears.
1878 → 1943 with AFK-150: the product preamble's 65 words, carried.
1943 → 1971 with AFK-416: the product preamble's designer half, 28
words over the paragraph it replaced — measured on that half now,
since an exploration is told it designs.
1971 → 1999 with AFK-600: the same 28 words of `PLAN_RULE`.
1999 → 2049 with AFK-566: the same 49 words of `PLAN_RULE`.
+7 with AFK-649: the push step names `push_main`, since afk's GitHub
App is the only pusher to main where it reaches a repo (ADR 0057).
2056 → 2100 with AFK-621: the same 44 words of `PLAN_RULE`.
2100 → 2128 with AFK-743: `STORED_QUESTIONS_RULE`, 28 words — a stored
question the conversation settles is taken back with `withdraw_questions`,
rather than left in the user's Inbox reading as owed (measured 2128).
2128 → 2165 with AFK-822: `EXPLORATION_RULE` says how a canvas is drawn
now that the `design` skill is the user's command alone — Artifact
`quickstart` for the Design type, and what to do where there is none or
no tool — 37 words net. Without them an exploration is told to draw
with nothing it can see (measured 2165). +9 when the fallback stopped
naming `artifact-design`, which 2.1.296's catalogue did not list: it
follows whatever page guidance the tool names (measured 2174).
2174 → 2212 with AFK-916: `PRODUCT_MOVE_RULE`, 38 words — an
exploration can move its product into another client, and hears what
follows the client and what stays (measured 2212). 2212 → 2222 with
AFK-993: the move became the user's, and reach joined what follows.
2222 → 2270 with AFK-999: the consent rule opens on afk's own tools, which
afk's plugin now approves without the classifier, so a session stops
asking consent for them, and names `call` and `grants`, which turn the
user's yes into a grant that outlives a revive (48 words, measured 2270).
2270 → 2315 with AFK-1038: every typed message reaches the session in a
speaker block afk writes, and it has to know only that block names who
spoke (SPEAKER_RULE), or a forged header in typed text speaks for anyone.
2315 → 2339 with AFK-1317: an existing epic is offered from the briefing's
list, and an origin names the epic a loose end it places belongs in, so
the Do files it there rather than in none (AFK-1222).
2339 → 2351 with AFK-1337: `ORIGIN_ANSWER_RULE` says a drafted loose end,
whose Do has closed, goes into the origin's epic by a forward with `epic`.
2351 → 2373 with AFK-1574: `STORED_QUESTIONS_RULE` names the checks
ask_questions hands a batch back for before it is stored — the open
asks, the existing todos, the todo's criteria, the current state — and
that a later turn withdraws what it settles (23 words, measured 2373).
2373 → 2391 with AFK-1579: `ORIGIN_ANSWER_RULE` says an origin answers
with its recommendation and forwards only for context the user holds.
2391 → 2395 with AFK-1578 (found work filed without the user's yes):
`ORIGIN_ANSWER_RULE`'s take-it clause says how a taken finding is
settled — file, decline with a reason, or card a decision of the user's —
where it said a card was owed, so the origin files found work itself. `EXPLORATION_RULE` calls a taken loose end found work, not the
user's signal.
2395 → 2465 with AFK-1712: `CHAIN_RULE`, heard at every altitude,
gives a noun phrase one possessive, with two examples (65 words), and
the rewrites of the chains the briefing carried add a few more.
2465 → 2517 with AFK-1750: make_plan waits for a plan Verify's pass,
and how the exploration asks for one and hears it (52 words).
2517 → 2529 with AFK-2132: the clone step names `$AFK_SCRATCH`, the session's
own scratch directory, and that afk deletes it, so no session improvises
a /tmp path nothing owns (12 words, measured 2529).
explore: 2529, the builder ceiling it reached.
```

## The retired `architecture` builder seat

```text
1240 with AFK-191: the product preamble plus the 65 words the pass
shares with an exploration — the pill it should offer for the todos it
files, and the finish that takes its card off *needs you*. It had heard
nothing about itself at all, while holding `set_title`, `end_session`
and `ask_questions` through the surface it shares. Raising `product`
raises this too. Built at 1240.
1240 → 1274 with AFK-207: the product's 23 words and the epic offer's
11, carried.
1274 → 1267 with AFK-235: the finish rule's 7 fewer words.
1267 → 1318 with AFK-284: `ORIGIN_ANSWER_RULE`'s 51 words. A pass was
refused as a question origin and so never told the rule; it is one now,
and every todo it files is a shape it settled with the user, so it hears
the rule whole rather than the finder's half.
1318 → 1297 with AFK-265: `SESSION_FINISH_RULE`'s 21 words go. A session
no longer declares its own finish — the rest verdict reads the end of
its turn and the platform ends it (ADR 0033) — and nothing replaces
the paragraph, because telling a session a model reads its last message
is an invitation to write for the classifier.
1297 → 1382 with AFK-290: the product's 42 words carried and the
client's 43. A pass draws work and files it, so a Do's finding comes
back to it exactly as it does to an exploration.
1382 → 1390 with AFK-296: eight more words in `ORIGIN_ANSWER_RULE` — the
mark a loose end arrives under, the flag that takes one over, and that
the card it owes is what lets this session end. Named rather than
explained, as the rest of the rule is.
1390 → 1455 with AFK-150: the product preamble's 65 words, carried.
1455 → 1483 with AFK-416: the designer half's 28 words, carried.
+7 with AFK-649: the push step names `push_main`, since afk's GitHub
App is the only pusher to main where it reaches a repo (ADR 0057).
1490 → 1518 with AFK-743: `STORED_QUESTIONS_RULE`, 28 words — a stored
question the conversation settles is taken back with `withdraw_questions`,
rather than left in the user's Inbox reading as owed (measured 1518).
1518 → 1546 with AFK-999: the consent rule opens on afk's own tools, which
afk's plugin now approves without the classifier, so a session stops
asking consent for them, and names `call` and `grants`, which turn the
user's yes into a grant that outlives a revive (28 words, measured 1546).
1546 → 1591 with AFK-1038: every typed message reaches the session in a
speaker block afk writes, and it has to know only that block names who
spoke (SPEAKER_RULE), or a forged header in typed text speaks for anyone.
1591 → 1615 with AFK-1317: an existing epic is offered from the briefing's
list, and an origin names the epic a loose end it places belongs in, so
the Do files it there rather than in none (AFK-1222).
1615 → 1627 with AFK-1337: `ORIGIN_ANSWER_RULE` says a drafted loose end,
whose Do has closed, goes into the origin's epic by a forward with `epic`.
1627 → 1650 with AFK-1574: `STORED_QUESTIONS_RULE` names the checks
ask_questions hands a batch back for before it is stored — the open
asks, the existing todos, the todo's criteria, the current state — and
that a later turn withdraws what it settles (23 words, measured 1650).
1650 → 1790 with AFK-1579: `ORIGIN_ANSWER_RULE` says an origin answers
with its recommendation and forwards only for context the user holds, and `STANDARD_SETTLES_RULE` has a pass decide what its standard settles and stage only taste.
1790 → 1795 with AFK-1578 (found work filed without the user's yes):
`ORIGIN_ANSWER_RULE`'s take-it clause says how a taken finding is
settled — file, decline with a reason, or card a decision of the user's —
where it said a card was owed, so the origin files found work itself.
1795 → 1865 with AFK-1712: `CHAIN_RULE`, heard at every altitude,
gives a noun phrase one possessive, with two examples (65 words), and
the rewrites of the chains the briefing carried add a few more.
1865 → 1877 with AFK-2132: the clone step names `$AFK_SCRATCH`, the session's
own scratch directory, and that afk deletes it, so no session improvises
a /tmp path nothing owns (12 words, measured 1877).
architecture: 1877, the builder ceiling it reached.
```

## The retired `role` builder seat

```text
1489 with AFK-336, on the product preamble as it stood before AFK-150
(1240) plus a role's own paragraph — its accountability, its tools (an
exploration's, and the ops manager's own as they stood), its documents, and the
write-back habit — and the two it shares with an exploration and a
pass, `ORIGIN_ANSWER_RULE` and `EPIC_OFFER_RULE`.
1489 → 1554 with AFK-150: the product preamble's 65 words, carried —
the same delta `architecture` above took, since a role extends
`product` the same way. Raising `product` raises this too.
1554 → 1554 with AFK-374: "in this product's tree under `roles/`" goes
(a role's documents are its own now, not filed in a tree), replaced by
"your own documents" — a few words shorter, so the ceiling is
unchanged and still comfortably clears the actual count.
1554 → 1579 with AFK-416: the designer half's 28 words, carried
(measured 1579, the role paragraph having shrunk by 3 under AFK-374).
1579 → 1582 with AFK-451: the product manager hears
`PRODUCT_MANAGER_ORIGIN_ANSWER_RULE` in place of `ORIGIN_ANSWER_RULE`
— file, decline or roadmap a taken loose end, no card — 3 words longer.
1582 → 1615 with AFK-496: `PRODUCT_MANAGER_EPIC_RULE` in place of
`EPIC_OFFER_RULE` — the product manager makes the epic itself, says who
may have filed the members, and where it is reported — 33 words longer.
+7 with AFK-649: the push step names `push_main`, since afk's GitHub
App is the only pusher to main where it reaches a repo (ADR 0057).
1622 → 1646 with AFK-700: a route reaches a role fresh unless its
newest session is warm, so the role paragraph says a promised
follow-up goes in its documents or on the todo (measured 1646).
1646 → 1674 with AFK-743: `STORED_QUESTIONS_RULE`, 28 words — a stored
question the conversation settles is taken back with `withdraw_questions`,
rather than left in the user's Inbox reading as owed (measured 1674).
1674 → 1702 with AFK-999: the consent rule opens on afk's own tools, which
afk's plugin now approves without the classifier, so a session stops
asking consent for them, and names `call` and `grants`, which turn the
user's yes into a grant that outlives a revive (28 words, measured 1702).
1702 → 1747 with AFK-1038: every typed message reaches the session in a
speaker block afk writes, and it has to know only that block names who
spoke (SPEAKER_RULE), or a forged header in typed text speaks for anyone.
1747 → 1778 with AFK-1317: an existing epic is offered from the briefing's
list, and an origin names the epic a loose end it places belongs in, so
the Do files it there rather than in none (AFK-1222).
1778 → 1801 with AFK-1574: `STORED_QUESTIONS_RULE` names the checks
ask_questions hands a batch back for before it is stored — the open
asks, the existing todos, the todo's criteria, the current state — and
that a later turn withdraws what it settles (23 words, measured 1801).
1801 → 1819 with AFK-1579: `ORIGIN_ANSWER_RULE` says an origin answers
with its recommendation and forwards only for context the user holds.
1819 → 1888 with AFK-1712: `CHAIN_RULE`, heard at every altitude,
gives a noun phrase one possessive, with two examples (65 words), and
the rewrites of the chains the briefing carried add a few more.
1888 → 1900 with AFK-2132: the clone step names `$AFK_SCRATCH`, the session's
own scratch directory, and that afk deletes it, so no session improvises
a /tmp path nothing owns (12 words, measured 1900).
role: 1900, the builder ceiling it reached.
```

## Above `docs: 110`

```text
AFK-2019: each seat on its composed briefing, measured 25 Oct 2026
(docs 97, client 1348, explore 3738, either pass 3088, Do 5445, a
Verify's longest 519, pm 3743, ux 3343, tech 3768, ops 5222, security
3936, delivery 4197), each about 2% over.
tech 3840 → 4070 with AFK-2363: the register text asks every Quality
register for a Developer experience row, its targets' syntax and how a
tech lead proposes it where missing (about 210 words, measured 3988).
explore 3810 → 3880 and pm 3820 → 3860 with AFK-2929: every finder now
hears that found work goes to upkeep, the epic test and the fold-in's
bound, in LOOSE_ENDS_RULE, ORIGIN_ANSWER_RULE and EXPLORATION_RULE
(measured 3848 and 3839, after trimming each sentence to its least).
tech 4070 → 4110 and ux 3410 → 3450 with AFK-3348: each pass ends on
the rule-use step (`ruleUseStep`): with no size cap on a policy, a
decision on every rule no Verify cited is what keeps it small (about
45 words; 4098 and 3438 measured before the sentence was trimmed).
explore 3880 → 3990 with AFK-3126: on a product with standing roles an
exploration hears which questions to mark for a role, and that the
UX manager holds its draw gate (96 words), and `EPIC_OFFER_RULE` makes
joining an open epic its own call (6 more), measured 3949.
do 5550 → 5670 and verify 540 → 640 with AFK-1855: every Do and every
Verify hears the product boundary (`PRODUCT_BOUNDARY_RULE`, 86 words),
measured 5573 and, a release Verify's, 614.
explore 3990 → 4080 with AFK-2431: where the architect takes
questions, an exploration whose plan changes the product's shape asks
it before its filing card, carries its board and files the build
behind its trust todo (`EXPLORATION_SHAPE_RULE`, 79 words, measured
4040 after trimming). The seat is briefed with every role on.
Every seat but docs and verify rose with AFK-3588: `THING_RULE`, heard
at every altitude (179 words), and the rewrites for things written as
things, which name who acts and so add a word here and there. Measured
client 1544, explore 4230, codebase and UX pass 3282, Do 5844, pm 4060,
ux 3597, tech 4478, ops 5512, security 4274, delivery 4519, architect 4423.
explore then rose with AFK-3594: an exploration asks where filed work
goes in the Plan as its filing card's last question, and places it
with place_item on the answer (`EXPLORATION_PLACING_RULE`).
Every seat but docs, client, verify and ops rose 20 with AFK-2701: the
workspace paragraph says logs and other working files go under
`$AFK_SCRATCH` too, never loose in /tmp (`SCRATCH_FILES`, 18 words).
Measured explore 4337, codebase and UX pass 3298, Do 5871, pm 4076,
ux 3613, tech 4494, security 4290, delivery 4535, architect 4439.
Every product seat +30 to +55 with AFK-4686: `LOOSE_ENDS_RULE` carries
upkeep's filing floor (`FILING_FLOOR_RULE`, about 45 words, trimmed to
its least), and a Do's draft takes `tier` too. Measured explore 4383,
codebase and UX pass 3344, Do 5922, pm 4230 (4200 → 4240, on top of
AFK-2880's), ux 3659, tech 4540, ops
5721, security 4336, delivery 4581, architect 4485.
```

## Above `client: 1705`

```text
Every seat but docs and verify rose about 50 with AFK-7231: an item
for a person is named by its Inbox label, never a card
(`INBOX_LABEL_RULE`, heard at every altitude). Measured client 1602,
tech 4850 and ops 5916, and on main past AFK-7458, AFK-7278,
AFK-7275 and AFK-5354, tech 4858, ops 6267, security 4374 and
architect 4550.
client 1605 → 1665 with AFK-3684: `PLAN_RULE`, which a client's
exploration hears too, has a plan name each complete journey whose
step it breaks, the step and the todo that rewrites it (57 words,
trimmed to its least), measured 1662.
client 1665 → 1705 with AFK-10210: a product whose product manager is
on takes what a client's exploration files there, and refuses it an
epic (`HANDED_ON_ELSEWHERE_RULE`, 37 words, trimmed to its least),
measured 1700.
```

## Above `explore-off: 4710`

```text
An exploration on a product whose product manager is off is a seat of
its own since AFK-10210, which serves the two apart: it places what it
files and writes its criteria (`explorationAcceptanceRule`), words the
corpus never measured while one seat stood for both. Measured 4703.
```

## Above `do: 5960`

```text
do 5930 → 5960 with AFK-5505: a Do whose criteria name a journey or a
still records them with `record_journeys` and waits on their Accepts
before it lands (`roleProductClause`'s sentence, 33 words). Measured 5955.
```

## Above `do-click-ops: 5960`

```text
A Do with the Click ops switch on is a seat of its own (AFK-10228): its sourcing order offers a device-code
run and a click op, and its walls make two of the four reasons for one.
```

## Above `verify: 640`

```text
A Verify of each kind is a seat of its own (AFK-8470), each held to the 640 a change's was.
```

## Above `pm: 4240`

```text
pm 3860 → 3890 and architect 3840 → 3860 with AFK-2432: a proposal that
changes the product's shape carries the architect's change, in the
product manager's rule, `propose`'s architecture and the architect's
answer to it, measured 3882 and 3848.
pm 4090 → 4200 with AFK-2880: where the accepted Ops policy names a
place that serves people, the product manager says what measures each
goal in use, proposes the work for a goal nothing measures, and keeps
that work to what the Security standard's Classes of data allows,
asking first where it is silent (`goalsInUseClause`, 85 words). The
seat is measured on a serving policy, the richest branch: 4184.
```

## Above `ux: 3715`

```text
ux 3665 → 3715 with AFK-7230: `keepsClause`, the calls its documents
keep for the user and that it rules on every other (about 90 words),
measured 3703.
```

## Above `tech: 5120`

```text
tech 4110 → 4190, ops 5330 → 5360, security 4020 → 4100 and delivery
4280 → 4340 with AFK-3547: each signed document's role hears that its
first draft is an Inbox item, never a card, and how it is answered and
redrawn (`firstDraftRule`, about 70 words), measured 4182, 5343, 4091
and 4325 after trimming it to its least.
tech 4190 → 4290 with AFK-3674: the register's shape, the row test,
each other thing's home, the short cell, declining to carry anything
else, and the Developer experience row's figures on the targets: line
(about 100 words), measured 4283.
tech 4545 → 4660 with AFK-5235: every register has a Change reach row
beside its Developer experience row, its four targets in the Target
cell, who holds and reads it, and how it is proposed (about 110 words,
trimmed to its least), and the pointer line's opening words, which
register-shape.ts looks for and the brief never named, measured 4658.
tech 4660 → 4730 with AFK-4645: the register brief says where Q1 and
Q2 are read, on any surface: replayed journey steps at each release,
probes in production, and release timings alone for an app on people's
devices (62 words, trimmed to its least), measured 4720.
tech 4730 → 4800 with AFK-7225: the Quality reference beside the
register — its one table, the rows it refuses, that only the tech lead
writes it with no card, and that the register holds where they
disagree — with the Held and Read cells' rules moved into it rather
than said twice (about 60 words, trimmed to its least), measured 4787.
tech 4860 → 4975 with AFK-7230: `keepsClause`, the calls its documents
keep for the user, that it rules on every other, and that another
role's call goes back to be asked of that role (about 90 words),
measured 4951.
tech 4975 → 5095 with AFK-4480: a register row's quality and target
are what a person using the product sees, never a part of how it
runs; a target gives its numbers, for a speed the data size and load;
a row from an incident names what people lost; and a growth check is
a Held cell's (about 120 words, trimmed to its least), measured 5070.
tech 5095 → 5120 with AFK-7407: the line naming its Quality reference
beside its documents, by doc_id or how to make it (about 25 words),
measured 5095.
```

## Above `ops: 6650`

```text
ops 5525 → 5575 with AFK-2876: the ops-schedule block's `serves` key,
its three kinds of place and `serves: none` (about 50 words), measured
5560.
ops 5575 → 5625 with AFK-3311: file_ask hands back the open asks the
work already needs, once, and refuses a paste slot on an open ask's
card row (about 45 words, trimmed to its least), measured 5603.
ops 5625 → 5675 with AFK-1968: the Ops lessons document, rewritten
rather than appended to, and read before a trust, an ask or a leak's
todo (about 50 words, trimmed to its least), measured 5653.
ops 5725 → 5775 with AFK-2878: the operations pass, in one sentence
beside `serves`, and its skill's line among the ops seat's own (about
50 words), measured 5746.
ops 5775 → 5875 with AFK-7220: a command another session hands over
off-turn reaches it first, and the rules on what keeps a command for
the user's own hand (about 160 words), measured 5855 beside AFK-7135's line.
ops 5875 → 6100 with AFK-7278: No machine access judged per act, and
the second-ask rule's administrator key with its scope, expiry, use
and amendment, each a criterion (about 220 words, trimmed to its
least), measured 6075 beside AFK-7220's.
ops 6100 → 6225 with AFK-7275: a Do's ask for a key already on the
Credentials card is answered with credential_reach and a wait, never
on a key that reaches a delivered environment (about 100 words, the
text its evals ran on), measured 6204 beside AFK-7278's.
ops 6270 → 6350 with AFK-7638: the never-forward rule moves into
COMMAND_RULES, so the brief carries it at every wake and not only on a
routed command (about 75 words), measured 6343.
ops 6350 → 6385 with AFK-7579: the second-ask rule counts every listed
ask, names where what the key makes is kept, and puts set_expiry,
file_trust and the Security lead's question in the filing turn, the
text its eval case passed 6 of 6 on (about 60 words, trimmed to its
least), measured 6364 beside AFK-7638's.
ops 6385 → 6500 with AFK-7230: `keepsClause`, the calls its documents
keep for the user and that it rules on every other (about 90 words),
measured 6482.
ops 6500 → 6525 with AFK-7407: the line naming its Ops reference
beside its documents (about 25 words), measured 6507.
ops 6525 → 6600 with AFK-9601: what Proof session may answer on
staging's fixture board is the asking Do's own act, never an Ask, and
what stays a person's there (about 55 words, trimmed to its least),
measured 6574.
ops 6600 → 6650 with AFK-11188: a trust todo's title opens with the
verb of what Accept does, and the Reword refusal (about 55 words,
trimmed to its least), measured 6600.
```

## Above `ops-click-ops: 7150`

```text
The ops manager with the Click ops switch on (AFK-10228): its sourcing clause offers a device-code run and a
click op, and says what a click op carries, never does, and states of cost and terms (about 430 words over
the ops seat's, trimmed to its least). Measured 7028.
ops-click-ops 7050 → 7150 with AFK-11188, the ops seat's trust title rule, measured 7113.
```

## Above `security: 4610`

```text
security 4375 → 4480 with AFK-7230: `keepsClause`, the calls its documents
keep for the user and that it rules on every other (about 90 words),
measured 4468.
security 4480 → 4550 with AFK-7945: a change that narrows and rewrites
files the narrowing alone, and a reworded rule narrows only where it
allows nothing more (about 60 words), measured 4533.
security 4550 → 4610 with AFK-9614: a relax-later rule, a change to
which control counts and a rule on a subject the standard didn't name
are never narrowing (about 60 words), measured 4594.
```

## Above `delivery: 4610`

```text
delivery 4585 → 4610 with AFK-5068: a todo read_upkeep lists under
`actOn` is the second exception to changing nothing on another's
behalf, and how it is acted on (about 65 words), measured 4592.
```

## Above `architect: 4720`

```text
The architect (AFK-2427), measured at 3795: a role's base and its
Architecture's form, which no tool states.
3860 → 3990 with AFK-2431: how it answers an exploration's change of
shape, and how an element not yet built cites its key as planned,
which no tool states either (measured 3943 beside AFK-2432's sentence).
architect 3990 → 4090 with AFK-2429: it consults the other side
before a relationship's change, and answers a consultation itself
(about 95 words, and `consult`, `read_consultations` and
`answer_consultation` in its tools), measured 4042.
architect 4090 → 4130 with AFK-2434: it proposes a split or a merge
only when told one may pay, with propose_shape (31 words).
architect 4130 → 4150 with AFK-3547: `firstDraftRule` in place of the
card's sentence, measured 4137.
architect 4150 → 4240 with AFK-3331: the Edge column, what an edge
is and how its cell reads, and that a missing column is drift (about
90 words), measured 4227.
architect 4555 → 4650 with AFK-7230: `keepsClause`, the calls its documents
keep for the user and that it rules on every other (about 90 words),
measured 4639.
architect 4650 → 4675 with AFK-7407: the line naming its Architecture
reference beside its documents, by doc_id or how to make it (about 25
words), measured 4664.
architect 4675 → 4720 with AFK-9518: a first drawing records no
relationship, and its why names the Architecture change that follows
its Accept for each one check_views lists as unrecorded (42 words),
measured 4717.
```
