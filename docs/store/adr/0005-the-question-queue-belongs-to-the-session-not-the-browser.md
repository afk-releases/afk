<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0005 The question queue belongs to the session, not the browser" (5577a7a5-4f5b-4d6a-bb2b-6a4005f3d2c1); change it there. -->

# 0005 The question queue belongs to the session, not the browser

`ask_questions` (AFK-102) sends the question being asked plus up to three
speculative successors, each premised on the recommended answer to the one
before. The call resolves on the first new answer; the rest of the batch stays
on offer, so the human keeps answering with no wait while the session re-plans.

**The queue that holds that batch is `LiveSession`'s, one copy per session.
Every viewer renders it; answers arrive from whichever surface the human is
holding.** (AFK-111, 2026-09-04.)

## Why not the browser, which is where it started

It was client state at first, and ephemeral on purpose: the held tail only
matters in the seconds between a resolve and its refill. That is true of the
browser that answered. It is false of every other one.

A phone woken by the push seeded its queue from the first call of AFK-107's
grill, watched the desktop answer the next nine, and went on offering question
one — labelled "10 of ~17", because the settled count was read from the
transcript, which every viewer receives, while the question came from a batch
that had been dead for an hour. Nothing cleared it: the queue was cleared only
by a new call arriving or by the turn ending, and neither had happened.

A narrower fix was available and was rejected: flush the tail when the call it
came from is resolved by someone else. It fixes the phantom, and handover works
whenever a call is *pending* — every surface shows that question and any can
answer it. What it does not fix is the window while the session re-plans, where
the tail exists only in the browser that answered. Measured across that grill:
6, 9, 12, 17, 19, 43, 52, 69 and 104 seconds. Picking up a grill half-way
through on another device is a thing that actually happens here, so the tail
has to be somewhere both devices can see.

## What follows from it

- **One press, one channel.** `POST /api/sessions/[id]/answer` takes
  `{question, labels, otherText}` from any surface. The question text names
  which question is being answered and must match the head of the queue: a
  press against a card that has already moved on lost the race and is dropped.
  The session owns the spec, so it — not the browser — decides what the press
  means: the answer text, whether it took the recommendation, whether the tail
  survives.
- **The call still parks on the permission slot.** Status, bell, push and the
  sessions list all read that one slot and none of them changed. What changed
  is who resolves it. *Amended by [0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md):*
  a Do's call that goes to its todo's origin first waits off the slot, and
  moves onto it only when a question is forwarded to the user.
- **State reaches viewers as a persisted `grill` event**, folded into a
  transcript field the way `model` is — last one wins. A viewer arriving
  mid-grill replays the stream and lands on the current question with no fetch
  and nothing to reconcile.
- **No optimistic advance.** The card renders what the session says and
  nothing else; between the press and the next state it locks with the choice
  still lit. A local guess would be a second copy of the queue, which is the
  thing this decision exists to prevent — and the guess is wrong precisely when
  another surface got there first.
- **The queue goes when the turn does.** A held question was premised on a
  conversation that is no longer running, and a held answer has no call left to
  reach.

## Amended by AFK-1040: the first press by a person allowed to answer wins

With several people on one board (epic AFK-1035), "whichever surface the human is holding" is no longer one human's. A question waits on its work's owner, the person accountable for the todo or exploration, or, while the work is unowned, on everyone who steers at its scope ([ADR 0078](0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md)).

- **Who may press.** The owner answers. While nobody owns the work, any Member or Admin may, and that first answer makes them its owner, so its later questions go to them alone. Anyone else's press is refused before it reaches the queue: `403` with who may ("Only Sam Okafor, who owns ACME-951, can answer it."). An Admin reassigns the work rather than answering for its owner, and from the `hub` delivery that carried AFK-13841's change at 19:41 UTC on 15 Dec 2026 anyone who steers there does ([ADR 0078](0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md)). The check is `answerGate` in `owners.ts`, in `POST /api/sessions/[id]/answer` and `POST /api/questions/[id]/answer`.
- **The race is unchanged.** Among the people allowed to press, the first press still wins and a later one is dropped as before.
- **Not here.** A plain tool permission card is anyone's who steers the session. A delivery card, a prd tool card and a policy card are their approver groups' alone, checked and counted when pressed ([ADR 0079](0079-approvals-name-who-may-give-them-approver-groups-checked-at-answer-time-and-approvals-needed-per-group.md), AFK-1041): a press from outside the group is refused saying who may, and an Accept short of its approvals needed is recorded and answered 202 with the count, the card still open.
- **A Mac** has one person, who owns or steers everything, so nothing changes there.

## Amended by AFK-13842: the person a question names, and anyone in its turn

Laurence's call of 11 Dec 2026 (AFK-13763's plan, part H; the Security standard's *Card answers*) reverses "the owner answers" for two more people, neither of whom an answer makes the owner. From the `hub` delivery that carried AFK-13842's change at 19:41 UTC on 15 Dec 2026:

- **The person a question names.** `ask_questions` takes `to`, a person who steers at the session's scope, resolved as the call arrives (`personNamed`) and refused with a line the agent reads where it names nobody there. One batch names one person or none. The question goes live while that person is in the turn and to their Inbox otherwise, and they answer it either way.
- **Anyone in the turn.** A question asked live that names nobody may be answered by anyone in the session's turn, and goes live while anyone is in it. Stored, it waits on the owner, as before.
- **The owner always answers,** and the first answer to unowned work still takes it. A refusal names who may: "Only Bo Lind, whom it asks, or Sam Okafor, who owns ACME-118, can answer it." or "Only Sam Okafor, who owns ACME-118, or someone in its turn, can answer it." `answerGate` reads both from the press (`AskedOf`): the live route from the queue and the session's turn, the stored route from the stored question.

## What was deliberately not done

A question already answered is not filtered out of an incoming batch. A session
that re-asks something verbatim is asking it, however daft, and a batch that
can silently empty itself is a call that can never be resolved — a hung grill
is worse than a duplicate click.

`useLiveSession`'s pending-permission scan still walks backwards for the last
*unresolved* permission item rather than checking only the last one. It was
looked at and left: with the card drawn from grill state rather than from a
permission item, a stale unresolved item can no longer put a question on
screen.

The reconciliation lives in `src/lib/grill.ts` as pure functions over a
`GrillState`, with the tests that used to drive the browser's copy driving it
directly.
