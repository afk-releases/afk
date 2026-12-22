<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Holds: asks and trust todos" (6f81bd81-0482-4f59-b078-c158ec5c9e40); change it there. -->

# Holds: asks and trust todos

### Holds: asks and trust todos

A todo can be a **hold** rather than work (AFK-525): `todos.hold` is `ask`,
`trust` or `issue`, nullable, set once at filing (migration 72; `issue` since
step `20261109114459`). A **linked todo** (`issue`, AFK-2655) is described
in [its own part](holds/holds-a-linked-todo-stands-for-an-issue-in-another-teams-tracker.md). From the `hub` delivery that carried AFK-14295's change at 10:47 UTC on 22 Dec 2026, `todos.hold` may also be `request` (step `20261217162839`), a **request** to a team outside afk that work waits on, described in [its own part](holds/holds-a-request-asks-a-team-outside-afk-for-what-work-needs.md). An **ask** is a todo
whose next step is the narrow act one of the four walls leaves the user
(AFK-464, `src/lib/walls.ts`: *No machine access* — stored as
`not_invited` —, *kept for a named person*, *an identity check*,
*physical*) — a credential only the user can make or grant, a dashboard
act, a named person's act, a check, a physical act, as steps the user
follows themselves, never the task behind it. From the `hub` delivery that
carried AFK-10228's change at 16:58 UTC on 27 Nov 2026, with the Click ops switch on, an act at *No
machine access* or *kept for a named person* is filed as a click op
wherever one can do it, which a person approves and signs in for and afk
does, and stays steps the user follows at *an identity check* and
*physical*, or where afk's list names no such platform ([A click op's
driver](../sessions/lifecycle/a-click-ops-driver.md)). No agent holds a login of its
own (AFK-682), so none of them is a sign-in for a session. It carries
`ask_steps` (migration 101, AFK-684), a JSON array of 1 to 8 steps
(`AskStep`: one act's text, at most 300 characters, outside its one fenced command from the `hub` delivery that carried AFK-10865's change at 06:58 UTC on 27 Nov 2026 (`readAskSteps`), and on one step an
optional paste slot: `{ name, scope, jobs, todos? }` for a key, `todos`
being refs of this product's todos whose Dos, and those Dos' Verifies
(AFK-1893), alone the key reaches from the moment it is saved, which takes scope product and jobs `["do"]` (AFK-1780), and which `file_ask` and `show_ask_working` refuse where one is not a todo of this product (AFK-2102),
or `{ name, plain: true, pattern? }` for a value that is no key, AFK-1173, which from the `hub` delivery that carried AFK-10867's change at 16:58 UTC on 27 Nov 2026 new filings refuse and old ones read as a text field), and, from that delivery, optional `fields`, the answers the step takes (a `choice` or a `text`, AFK-10867, and, from the `hub` delivery that carried AFK-10868's change at 09:23 UTC on 28 Nov 2026, an `output`, what a command printed), read as `Todo.askSteps`; an
ask filed before steps carries its one act in `hold_action` instead, read as
one step by `askStepsOf` until the ops manager rewrites it. `ask_due` is an
optional lapse. `hold_check` is its done-check as JSON (`AskCheck`):
`credential` (a variable on the product's or its client's Credentials
card, with an optional `probe` naming the provider that must accept the
key, AFK-920) — the fixed check Done runs before it closes the ask
(`ask-close.ts`) — or `key_vault_secret` (vault and secret name), which
`file_ask` refuses since AFK-4533 and which a stored ask still carries as a
check that cannot run, or `assembly` (a line the
ops manager checks), or null, where Done closes it. A
**trust** todo carries one amendment to a signed document: the Ops policy,
the Security standard (AFK-1004), the Quality register (AFK-2051) or the
Balance standard (AFK-2421), named by the amendment's `document`. On an
unmanaged product the ops manager's document is its Working agreement
(AFK-2654), so an `ops_manager` amendment there edits that, named so
wherever `signedDocTitle` reads it; afk itself files one, with no session,
when a person switches the architect or the tech lead against the
agreement's `roles`. Its role
files it with `file_trust`, from `tools/signed-amendments.ts`, wired to that
role's own document alone. The store reads `document_role` through
`amendedDocumentOf`, which throws on a role that names no signed document
rather than reading it as the Ops policy's. Its body says what the amendment is for. Its pane
line (`holdLine`) and its ref card's Trust badge name that document, read from
its newest amendment (`amendedDocumentsOf`, carried as `TodoReading.amends` and
the preview's `place.amends`, AFK-2064): "Trust · waiting on a Quality register
amendment". From the `hub` delivery that carried AFK-11833's change at 17:42 UTC on 30 Nov 2026, an
ops manager's amendment on an unmanaged product reads "Trust · waiting on a
Working agreement amendment" there, its Amends row "Working agreement": the
pane's read (`todoPaneFor`) and the preview's place carry `agreement` beside
`amends`, decided by `writesAgreement` in `domain/amendments.ts`, the one
function every reader of that fact calls, and a list's reading never carries it. The amendment's exact text is a row in `policy_amendments`
(migration 73, AFK-526): an edit of the accepted policy (`old_string` →
`new_string`), a first draft that creates it (`creates`, ADR 0103), or a
rewrite that replaces it whole (AFK-6983): `old_string` empty, `new_string`
the whole new text, and `rewrites_version` the accepted version it replaces.
`wrote_version` is the version a rewrite's Accept wrote. From the `hub`
delivery that carried AFK-10238's change at 12:12 UTC on 26 Nov 2026, every Accept stamps it, whatever the
amendment's kind, past Accepts were backfilled where exactly one version
matches, and `doc_history` reads it to name the trust todo on that `accept`
version. A rewrite is taken by every text
document's `file_trust` and `draft_amendment` as `rewrite`, refused for the
Architecture and a Working agreement (`rewriteRefusal`). Its Accept writes
only while `rewrites_version` is still the accepted one, and any other change
accepted first settles it at once as `refused` (`settleMovedRewrites`, from an
amendment's Accept and from `stampAccepted` in `tools/docs.ts`), its role told
as for any refused amendment. An edit another write left stale settles the
same way (AFK-10265): an Accept, a notice, an Undo of one and `stampAccepted`
each run `settleStaleEdits` beside `settleMovedRewrites`, which settles as
`refused`, answered by nobody, every edit of the document still waiting on an
open trust todo that no longer applies to the text as written, judged by
`applyAmendment`'s own test (line labels, the register's shape and a Working
agreement's check included, handed in as `staleEditCheck`). One on a closed
trust todo is left as it stands. The outcome stays null while it is pending. At most
one per trust todo is pending; `draft_amendment` supersedes it.

The ops manager files both with `file_ask` (on any product with an ops
manager) and `file_trust` (on every product too, since AFK-687), which add
the need edge from each work todo in the same transaction (`fileHold` in
`store/needs.ts`). So the work is held by
the ordinary needs rule ([The needs between todos](the-fields-on-a-todo-part-2-incident-and-milestone-marks-needs-and-history.md)), and the ready sweep starts it when the hold
closes done. A hold itself is never Do work: `startable` is false, Start
refuses it with a 409 whatever `despiteNeeds` says, it is in no Roadmap
row and never in an order, and Place's closure stops at it, counting it
neither as a +N mark nor as a stall. `src/lib/holds.ts` is the one reading.

**Its four parts.** The rest of this document moved word for word into four parts of its own in `architecture/entities/holds` on 26 Nov 2026, once it outgrew one read (AFK-9197). Read and edit each part there:
1. [Holds: an amendment is answered in the Inbox](holds/holds-an-amendment-is-answered-in-the-inbox.md): the pending amendment's Inbox item and its route, the roles told of each answer and told again, a note read as a rule, closing a trust todo, and the amendment slides of past decks.
2. [Holds: a question the user is not there for is stored](holds/holds-a-question-the-user-is-not-there-for-is-stored.md): the `deferred_questions` row and what is told and heard of it, held rows and batches, origin and role questions, subjects, pictures and pinned designs, presence, the store check, the chain, and a past deck's passes.
3. [Holds: a linked todo stands for an issue in another team's tracker](holds/holds-a-linked-todo-stands-for-an-issue-in-another-teams-tracker.md): filing through the four gates, the footer, the two routes that wait on a person, the caps, following the issue and closing it, replies, follow-ups, pauses, moves and the todo pane.
4. [Holds: an ask shows its working, is handed back or closes on its check](holds/holds-an-ask-shows-its-working-is-handed-back-or-closes-on-its-check.md): an ask's working and its gate, a second ask on one platform or for the same work, a click op, the hand-back and the send-back, where people see asks, the ask-check sweep, and why no invite is accepted.
5. [Holds: a request asks a team outside afk for what work needs](holds/holds-a-request-asks-a-team-outside-afk-for-what-work-needs.md): from the `hub` delivery that carried AFK-14295's change at 10:47 UTC on 22 Dec 2026, the request hold, `file_request` and its judge, the tracker route through a linked todo, its closings, Audit's rows and its page.
