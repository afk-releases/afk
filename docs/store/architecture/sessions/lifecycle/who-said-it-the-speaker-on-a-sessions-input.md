<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Who said it: the speaker on a session's input" (9857b17f-5792-4f58-a045-4f44c4f5e705); change it there. -->

# Who said it: the speaker on a session's input

## Who said it (AFK-1038)

`user_input` carries `person`, the speaker's id and name then, from
`actorFrom(req)` on the message, exploration and sitting routes (`UserInput.speaker`), but for a start Proof session makes, which has no speaker: from the `stg-hub` delivery that carried AFK-12497's change at 20:52 UTC on 4 Dec 2026 its first words go in as a peer's message (`receiveProofSessionMessage`, `first`).
What the CLI hears is that text inside a block afk writes,
`<afk-message from="…" role="…">`, the role being theirs at the session's
scope (`roleAt`), on the dev server too; `escapeOwnTags` turns any lookalike of
`<afk-message` or `<afk-note` in the typed text into `&lt;…`, so typing a
header speaks as nobody else. From the `hub` delivery that carried
AFK-12525's change at 05:47 UTC on 2 Dec 2026, a person's typed message to a product manager session,
and only that job, carries `event="<seq>"` too, its own `user_input` event,
which `record_demo_outcome` cites when it records an answer in words to a
milestone's slide carrying journeys (`withSpeaker`'s `event`, from
`session-messages.ts`). The seq proves nothing alone: the tool reads that
event in the store. Both engines take the block as text. A slash command stays bare. A message nobody
typed (a platform message, a retry nudge, a hand-back) carries no block.

On a hub, each product and client briefing defines "the user" once and names
who's who (`whosWhoClause`): the people with a role at the scope, who had the
session open as it was briefed, and the rule to ask the people who disagree
rather than follow the last speaker. It names the work's owner too (AFK-1040), who settles a
disagreement, as the people who disagree do while nobody owns the work. From the `hub` delivery that carried AFK-13842's change at 19:41 UTC on 15 Dec 2026, it
also tells the agent to name the person a question is for in its `to`, who
gets it live in the turn or in their Inbox, and that anyone in the turn may
answer one naming nobody, while the owner can always answer. From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, it lists each Guest at the scope's client as *⟨name⟩ (Guest: sees only what is addressed to them)*, and where it lists one, tells the agent to ask a Guest only about their own team or Ask (`GUEST_ASK_RULE`). Since the briefing is recorded once (adr/0008), anyone who
opens the session later and wasn't named is noted as `people_known`
(`how: "reading"`, by the stream route through `noteReader`), and the next
turn the session takes, whatever starts it, carries an `<afk-note>` line
saying they are reading, marked told by `people_told`. Nothing wakes a session
for it. The rest classifier is told the speaker (`TurnEnd.speaker`) on a hub
only, so a Mac's classifier input is as it was.

**Here now** is `here-now.ts`: each open transcript stream registers its
person, in memory, and every stream on the session is sent an `event: here`
frame with who is here and their role whenever that changes. A session that
can never be resumed closes its stream at once, so it shows nobody.
