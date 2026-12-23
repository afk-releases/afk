<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The idle hold: a role or an exploration ended after an hour" (38c3e1c2-be7e-42d9-ac30-c3efe3755273); change it there. -->

# The idle hold: a role or an exploration ended after an hour

A part of [The rest verdict: why a session stopped](the-rest-verdict-why-a-session-stopped.md): the hold that ends a role's or an exploration's session idle on a rest nothing of its own ends, and the ends that make room for work waiting on a cell. Its first two bullets moved here word for word from that document.

- **A role or an exploration idle on a rest nothing of its own ends is ended after an hour**
  (the `idle` hold, AFK-8246; explorations since AFK-8272). A role session at product altitude
  resting `waiting` with no real task, whether or not it waits on stored
  questions of its own, or resting `stalled`, has nothing to wake it: the
  ceiling arms only on a real task, the finish hold only on `finished` and
  the park only on a Do, and a wake that asks for a session hearing for
  the role passes one past `ROLE_WARM_CONTEXT` over. On 18 Nov 2026 three
  ops manager sessions were live at once that way, two idle for hours. So
  every rest of such a session, judged, carried or a peer's, arms the hold
  for `ROLE_WARM_MS` (`domain/sessions.ts`), the prompt cache's hour past
  which a route starts the role fresh rather than revive it, and `adopt`
  arms it from the rest the session came to before the restart, so one
  past the hour ends soon after: no sooner than `ADOPTED_VIEWERS_BACK_MS`
  after the adoption, as the ask nudge waits, since a fresh server reads
  no viewer until the pages reconnect (AFK-8272). Firing, it re-checks that the session is
  idle, not finishing or ended by hand, and still on such a rest; leaves it
  for the next rest to arm where it is not; and arms it again for a whole
  hour where a Do is asking it (`revivedBy`), a viewer has it open, or
  `idleHeld` reads a taken finding, a usage window on the account
  (`listLimitedSessions`) or the product's open sitting it presents, a
  failed read counting as held. Otherwise it writes `session_ended`
  `{ by: "afk", idle: true }` and ends the process, which the transcript
  reads as "session ended · by afk after an hour idle" and a stuck row as
  "Ended by afk after an hour idle". It loses nothing: a peer's message is
  saved for the role's next turn (AFK-7385), a reply revives the session
  while warm, and an answer to its own question revives it (AFK-1018). Over
  the 14 days to 18 Nov 2026, 62 of 367 such `waiting` rests woke after
  an hour, each of which now costs a revive, and 492 of their 610 idle
  pod-hours sat past it. An exploration at product altitude (job
  `explore`) takes the same hold, with the same spares (`idles` in
  `restFacts`): on 18 Nov 2026 four sat idle at once, one waiting on a
  day two weeks off. It loses nothing either: a peer's message is saved
  for its next turn, a reply revives it (`deliverToEndedExploration`),
  and an answer to its Questions or a Do's routed question revives it,
  since an idle end is not `endedForGood`. Its place on Explorations reads
  no end but a person's, so it stays where it was. From the `hub`
  delivery that carried AFK-14835's change at 13:07 UTC on 23 Dec 2026, an exploration at client
  altitude (job `explore`, named `client/<ref>`) takes the same hold, with
  the same spares, and every other effect `idlesOn` and `exploresOn` in
  `session-turn-ends.ts` decide: the guard reads it as reporting back
  (`reportsBack`), so its `waiting` rest on no task stands rather than
  being lifted to `needs_you`, and a wordless or unjudged turn rests it
  `stalled`. `idleHeld` reads no sitting for it, since a client has none.
  It loses nothing either: `peerReaderOf` in `peer-messages.ts` reads a
  `client/<ref>` name, keyed `explore:<id>` by `readerKeyOf`, so a peer's
  message to it is saved for its next turn and a reply revives it after an
  idle end or an end for room, as for one at product altitude; a sender of
  another client is refused as before. A client's `conversation` reader is
  no exploration and takes none of this. Before that delivery a
  client-altitude exploration takes no hold, since no message to it is
  saved.
- **Ended sooner where work waits for room** (AFK-11533). From the `hub`
  delivery that carried AFK-11533's change at 08:12 UTC on 30 Nov 2026, on a cell whose pool can't add
  a node (`doRoomKept`), while a Do's or a Verify's pod waits there for
  room, or afk holds a Do in its queue for the kept reserve (`startRoom`'s
  `kept`), `cells/room-ends.ts` ends that cell's idle role sessions and
  explorations at its reports, oldest rest first (`statusSince`, which an
  adoption reads back from the stored rest), passing over one adopted less
  than `ADOPTED_VIEWERS_BACK_MS` ago (`adoptedAt`), since a fresh server
  reads no viewer until the pages reconnect, one at a time: the next
  only once the last one's pod has left a report and a later report still
  shows work waiting, or two minutes on (`ROOM_END_SETTLE_MS`). Which rest
  may end is `endsForRoom` in `rest-holds.ts`: `stalled`, `waiting` with
  no real task, or `finished`, and a role's `needs_you` never (an
  exploration's may, below, from the `hub` delivery that carried
  AFK-13839's change at 19:41 UTC on 15 Dec 2026), with the idle hold's
  spares (a Do asking it, a viewer, `idleHeld`); a click op's driver is
  left to its own idle end. It ends as the idle hold ends one, its
  `session_ended` carrying `roomFor` (`{ ref, job }`), which the
  transcript reads as "session ended · by afk, idle, to make room for
  AFK-12's Do", and it comes back as an idle-ended session does.
  From the `hub` delivery that carried AFK-14628's change at 10:47 UTC on 22 Dec 2026, any other
  session's pod Pending for room there, a role wake's, an exploration's or
  a conversation's, is such work too, after a Do's or a Verify's
  (`otherPendingForRoom`): on a cell that sizes no pool, where it keeps a
  reserve, and on one that reports its pools, where the pod's own pool
  (the Dos' where it names none) is at its most nodes, when only idle
  sessions on that pool end for it. A new Do waits behind such a pod
  (`finishHolds`), so without this the local sample's one node held every
  new Do for days behind a role wake that idle explorations kept out. The
  transcript names its job: "… to make room for a tech lead session", "…
  for an exploration".
  From the `hub` delivery that carried AFK-14833's change at 09:27 UTC
  on 23 Dec 2026, a lander check's or a journey recording's pod Pending for room there is such work
  too, last (`checkPodWaiting`), as the agent of the cell says where the
  pod stands (`podSaidRoom` in `cells/session-queue.ts`, kept as `podWaits`):
  on a cell that sizes no pool and keeps a reserve, or one whose Dos' pool
  is at its most nodes, ending idle sessions on that pool alone, and never
  for a pod on a checks pool of its own that hasn't fallen back to the
  cell's pool, nor for one the checks quota refused. From the `hub`
  delivery that carried AFK-14879's change at 13:07 UTC on 23 Dec 2026, a word the cell sends of a
  check's pod once that check's run has ended counts for none of this
  (`podRoomOf` in `check-place/cell.ts`). After a session ended
  for such a pod has left a report, the next waits 15 s more
  (`CHECK_WORD_MS`), since the check's word that its pod was placed comes
  from the agent's poll rather than the report. The transcript reads "… to
  make room for a landing's check", or "… for a journey's recording". From
  that delivery an idle exploration at client altitude may be ended for
  room too, by the same rests and spares (`roomEndsOn` in
  `session-turn-ends.ts`, read only by `endForRoom` and `mayEndForRoom`,
  until the `hub` delivery that carried AFK-14835's change at 13:07 UTC on 23 Dec 2026, which folded it
  into `idlesOn`, as above), though until then the idle hold took none, and a Do's routed question
  revives it as it revives any idle-ended exploration.
- **An exploration asking a person** (AFK-13839). From the `hub`
  delivery that carried AFK-13839's change at 19:41 UTC on 15 Dec 2026, the idle hold also takes a
  product-altitude exploration's `needs_you` rest (`explores` in
  `restFacts`, `asksIdle` in `rest-holds.ts`), with the same hour and the
  same spares, re-armed on firing as above, and armed at an adoption from
  the rest the session came to before the restart. Its `session_ended`
  carries `asking: true`. A role's `needs_you` rest is left alone. A
  client-altitude exploration took no hold until the `hub` delivery that
  carried AFK-14835's change at 13:07 UTC on 23 Dec 2026, from which its `needs_you` rest is ended the
  same way, and its ended item stays in the Inbox as below, under its
  client and no product. From the same
  delivery `endsForRoom` takes such a rest too, with the same spares.
  The end loses nothing: from that delivery, where the rest came in a turn
  no person started, its Inbox item stays "Asking you" under the
  `stuck:<id>` key it had while live (`endedAskingItems` in
  `inbox/stuck.ts`), read from `exploration_standings` with
  `askingUnstarted`: an exploration at product altitude (or, from the
  `hub` delivery that carried AFK-14835's change at 13:07 UTC on 23 Dec 2026, at client altitude, its
  item naming its client through `clientOf`) whose last rest
  reads `needs_you` after a turn no person was in, holding its resume
  handle, still resumable, with no End by a person and nothing a person
  wrote after that rest. A reply from its pane revives it, and End it
  writes a person's End (`endEndedExploration`), which takes it out. One
  asking in a person's own turn stays the Explorations rail's, as it was
  while live. Over the 14 days to 11 Dec 2026, of 163 `needs_you` rests
  of explorations at product altitude on Dev Squad's hub, 139 woke or a
  person ended them within the hour; 16 woke later, each of which now
  costs one revive, and 6 a person ended later, 95 idle hours between
  them; two had not moved at the window's end, 294 hours between them. Of
  those 24, a Do put questions to 8 while they rested (`asked`, a spare),
  2 held a finding they had taken (`idleHeld`, a spare), and no record
  says whether anyone had them on screen (`viewers`).
