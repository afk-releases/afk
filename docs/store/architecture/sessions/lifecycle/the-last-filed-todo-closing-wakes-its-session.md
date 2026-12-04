<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The last filed todo closing wakes its session" (fc8f1167-2705-40c6-93fb-4749f2ab2da6); change it there. -->

# The last filed todo closing wakes its session

### The last of a session's filed todos closing wakes it to judge its own plan (AFK-289, AFK-305, AFK-1319)

The second thing that revives an origin, and the only one that is not a
question. Work reads as finished when its todos close, which is not the same
fact as the aim being met, so `work-review-sweep.ts` — the fourth clock on
`instrumentation.ts`, five minutes — wakes the session that filed it to say
whether it was ([ADR 0036](../../../adr/0036-an-epics-last-member-closing-wakes-the-session-that-drew-it.md)).

What is reviewed is a session's **whole yield**: every todo one exploration or
codebase pass filed, whatever epics they sit in (AFK-1319). It is due once
none of them is open (scheduled and iced count as open) and its newest close
is later than its stamp, so a session is woken once, when its last todo
closes, never once per epic. An epic two sessions filed into is reviewed by
each on its own closes, and nothing is woken for what a Do filed. The floor is
two todos, or one where the session has a plan (a document or design it made
its plan, ADR 0089). From the `hub` delivery that carried AFK-5729's change at 13:47 UTC on 4 Dec 2026, a
todo the platform closed unworked (`closed_by` among `HELD_FINDING_CLOSERS`:
held below upkeep's filing floor, or let go by upkeep's expiry) counts toward
neither the floor nor the session's newest close, so a session whose filings
are all held is never due. `work_reviews` holds one stamp per session, written
before the wake.

`filerReach.reviewWork` is `routeToOrigin`'s revival without its route.
There is no asker and nothing parked, so it writes no `revivedBy`, sets no
`wokenByRoute`, and arms no `watchRoute` and no settle: nothing has to come
back. The origin reads its plan, reviews it and comes to rest. Its turn is
traffic between sessions, carried rather than judged (AFK-457), so what ends
it is the rest it carries. One revived from `ended` (the event's `revived`)
had nothing standing and carries `finished`, "reviewed its finished work",
so the ten-minute hold above ends it (AFK-1088). Anything left for the user
goes on a card of its own, which holds it as any card does. A live origin
carries what stood before the review, or `waiting` where nothing did. A live
origin hears it as a platform message queued behind whatever it is doing — an
epic completing is nobody's emergency — and a dead one is revived on the job
its row already says. A dead origin that was a standing role's session, where
that role is live on the same owner now, is not revived: the live session
hears the review instead, opening with `standInNote` (AFK-449, `reach` —
the same rule `routeToOrigin` keeps, and `routeToRole`/
`routeLooseEndToProductManager` prefer that live session over the job's
newest row). A product has at most one session of a role live because of it.
Where none is live and the role filer is cold (`roleWarm`, AFK-700), a fresh
session of its role, titled `Work review · <date>`, hears it instead, with the
same `standInNote` (`reachedFresh`).

`workReviewMessage` restates what it asks for, for `routedQuestionsMessage`'s
reason twice over: the briefing is recorded once per conversation
([ADR 0008](../../../adr/0008-the-briefing-is-recorded-once-per-conversation.md)), so a revived origin
hears no new rules at all, and the origins this reaches predate the wake
existing. It carries the session's plans and designs, its other documents and
its todos' attachments; every todo it filed with its epic, outcome and closing
body, and the todos each one's sessions filed, flagging any filed outside that
todo's epic; and, for each epic its todos sit in, that epic's other todos with
their state and who filed them, so it sees what came after its plan and work
another session drew is never read as its own.

An origin with no row, or a row with no CLI session id, is the one refusal —
`routeToOrigin`'s. The sweep stamps `work_reviews` before it wakes and leaves
the stamp on when the wake fails, so such a session is skipped once rather than
retried every five minutes.

**A second reader, on a product with the product manager on (AFK-343).**
Beside waking the filer, the sweep offers every finished yield to
`SessionManager.notifyProductManagerOfReview` too, through `wakeRole`
(AFK-341) rather than `reviewWork`'s own revival: a fresh session, never a
revival of the filer's row, refused when the product manager is off or
already live for something else, and never tried again: the refusal is a
line in the server's log, at most hourly (`logRefusal`, AFK-7160). A live
product manager that is idle, resting `waiting` on its own stored cards
alone (no background task of its own live, no usage window holding it)
with nobody viewing it, or resting `stalled` within the same bounds
(AFK-7977), is replaced rather than refusing it, as every
unattended wake replaces one (`replaceable` in `role-wakes.ts`). The roadmap and the next agenda
need to hear a group finished whether or not the product manager drew it
itself, so this runs for every group, the filer's own included — `wakeRole`'s
already-live guard is what stops that case from waking it twice.
