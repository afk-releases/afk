<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The kick-off, finishing a session, and a deck's preparation" (7c104cbe-1ff0-41b5-b733-09a13583fc36); change it there. -->

# The kick-off, finishing a session, and a deck's preparation

### What the platform does with it (AFK-265)

**The recurring sitting is retired; a deck is only a kick-off** (AFK-1955, P5
of AFK-1909's plan). Until then the demo cadence assembled a deck each
interval, and the product manager's Demo card offered Prepare now. Proposals,
*What to place next*, by-eye checks and every role's questions are Inbox items
now (below), so the one sitting left is the **kick-off**: where the Roadmap
first reaches the user, and where they rethink it later. It is a deck, as a
first sitting always was, so the stage, Start, Finish, End and
`roadmapReachedUser` work on it unchanged. `kick-off.ts` holds it:

- **Switched on.** The roles route, a person's press switching the product
  manager on, calls `kickOffOnSwitch`. On a product that has never sat a deck
  (`hasSatDeck` false) and has none open, it prepares a kick-off. A product
  that already held one gets none on a re-switch.
- **Hold a kick-off.** `POST /api/products/[id]/kick-offs`, a person-only
  route (`PERSON_ONLY_ROUTES`, `notAPersonRefusal`), from the Roadmap card.
  It refuses (409) while a kick-off is open: preparing, ready or under way
  (`kickOffOpen`, `kickOffCardState`).
- **Preparing.** `prepareKickOff` wakes the product manager unattended with
  `replaceIfLive`, never waiting for money, since a person pressed it
  (AFK-1948). Its task is `KICK_OFF_TASK` on a never-sat product, deriving
  the Roadmap from the goals (`ROADMAP_ASSEMBLY_TASK` renamed), and
  `HOLD_KICK_OFF_TASK` otherwise, redrawing the Roadmap it holds with the
  changes it proposes. The deck is inserted after a wake that started a
  session, knowing that session (`assembly_session_id`), as the cadence's was.
  Its title is `preparingKickOffTitle`, label `Kick-off`.
- **Nothing carries.** `createDeck` copies nothing into a kick-off. Until
  AFK-1955 every new deck carried the last one's unanswered slides (AFK-380).
  A past deck's `carried_from_slide_id` stays its record.
- **The migration** `20261029020407_demo-cadence-retired` nulled every
  product's cadence columns (`demo_cadence_interval_days`,
  `demo_cadence_hour`, `last_demo_wake_at`, kept unread). On each cadence
  product's newest unheld deck it holds an attended one, and fails one nobody
  sat, "retired with the recurring sitting", stamping `announced_at` so it
  pushes nothing. A hold there would once have made its build read as
  shown at a sitting, which the release train took before AFK-1868.

**A `finished` verdict ends the session, ten minutes later** — every job but a
Do (`endsOnFinish`), and, from the `hub` delivery that carried AFK-11406's
change at 09:23 UTC on 28 Nov 2026, but a click op's driver whose run is live, which its idle end signs
out and ends five minutes after its turn instead ([A click op's driver](../a-click-ops-driver.md)). From the `hub` delivery that carried AFK-15176's change at 00:18 UTC on 31 Dec 2026, a role's finish hold is put off while a subagent or workflow it launched is still live (`SubagentKeep` in `subagent-keep.ts`), until the turn its report starts, or `WAITING_CEILING_MS` from the first end put off. Until AFK-1955 a `product_manager` session whose current
deck still had an unanswered slide was excluded too (AFK-380), waiting for a
day's sitting. A kick-off keeps no session alive: each input reaches the live
product manager or wakes one with the sitting's rules (below). A preparation
replaces an idle product manager outright: `wakeRole`'s `replaceIfLive`,
bounded by `isMidTurn` so a session actually mid-turn is never pulled out from
under itself, and since AFK-1627 by a finding the session took and still owes a
card for (`holdsTakenFinding`), which a replace would drop ([ADR 0033](../../../../adr/0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)). Since
AFK-382 a replacement holds the deck only where a slide on it was answered
accepted, rejected or redirected (`endByHand({ replacing: true })`).
Every other unattended wake of a role replaces a narrower case
(AFK-7160, `replaceable` in `role-wakes.ts`): a session that is idle, rests
`waiting` on its own open stored cards alone, carried or not (no
background task of its own live, no usage window holding it), holds no
taken finding and has nobody viewing it. Its cards stay in the Inbox and their
answers reach the fresh session (AFK-1018). One that rests `stalled` within
the same bounds is replaced too, card or none (AFK-7977), since nothing else
ends it, and the replace logs a line under `role-wakes` naming the ended
session and its rest line. A turn that ended before it said anything rests
`stalled` too, on `WORDLESS_LINE` (AFK-9176), and its replace also puts back
the told stamps on what that session never heard (`putBackUnheard` in
`lost-tells.ts`, writing `told_lost`), since a `replaced` end is one the
lost-tells sweep passes over, so each teller says it again to the fresh
session. With two sessions of the role
live, each must be replaceable and each is ended, or the wake is refused
`already-live`, the refusal naming the session that refused (`holder`). A
scheduled pass's own wake (`wakeRole`'s `pass`, AFK-9568), the pass
schedule's for the codebase, UX and security passes (`PASSES_BESIDE_ROLE`),
reads only the live passes of its own kind (`passKindOf` in
`domain/sessions.ts`): one of those is replaced or refuses as above, and any
other live session of the role stays live beside the fresh pass, never
ended. The operations pass keeps the plain rule, since the ops manager's
readers take its first live session. An attended wake, Run now's, keeps the plain refusal, and
a refused unattended wake says so in the server's log at most hourly
(`logRefusal`). Each `already-live` refusal is also noted, every time, in
`held_wakes`, as a spell kept for the session that refused (AFK-8391):
one that finds the holder
mid-turn breaks the spell, and a spell whose refusals span two hours with the
holder at rest tells afk's ops manager once, or afk's tech lead where the
holder is that ops manager (`held-wake-check.ts`, a told-once reading). A
scheduled pass's refusals go to one spell of the pass instead, held under
`pass:<kind>` whichever session or cause refused (AFK-9568): a live pass of
its kind at rest, a restart's adoption and another wake of the role under
way count, and its `holder_status` lists each; a pass of its kind mid-turn,
money, a pause or a held pool break it. Its tell is `HELD_PASS_TASK`, with
the reasons and the ref of each refusing pass.
Any wake replaces a session `starting` for 20 minutes (AFK-7392,
`stuckStarting`), which `tell` passes over; its start fails, so what it was
told goes again to the fresh one.

**Every way a session comes to read `finished` arms the hold** (AFK-1088).
The hold lives in the server's memory and its callback re-asks everything
when it fires, so three paths had left sessions `finished` and up until End:
seven explorations and two Dos on a client's product on 16 Oct 2026. Now:

- **A rest that reads `finished`**, judged or carried (`carryRest`), arms it.
  A peer's message inside the hold cancels it and carries `finished` again,
  which re-arms it.
- **A work review that revives an ended session** carries `finished`, not
  `waiting` (`settleTurn`, the starter's `revived`), so it is held like any
  other `finished` rest.
- **A restart** (`adopt`) arms it on an idle session whose restored rest is
  `finished`, for what is left of the hold since it came to rest
  (`statusSince`, as the park hold counts it); one already past it ends at once.
- **The last Do asking letting go.** A hold that fires while a Do still asks
  (`revivedBy`) returns and arms nothing, so `endIfReleased`, for a session
  the route did not wake, arms a whole hold afresh on one idle and resting
  `finished` (`holdIfFinished`). One already holding keeps its timer.

**The stage has its own End** (AFK-473), because product manager sessions are
kept off Explorations, as every role's are (AFK-701). It is the header's End, through the same route, so it
holds the deck. It asks first only where
a turn is in flight (`endAsksFirst`): nothing carries from a kick-off, so the
count of slides that would carry, which it asked about until AFK-1955, is gone.

**A preparation settles on its first rest** (AFK-382). The deck records the
session preparing it; `due_at`, a cadence deck's demo hour, is null on a
kick-off. The lead before the hour (AFK-544) went with the cadence. The
preparing session's
first rest verdict decides: `finished` with a slide on the deck stamps
`assembled_at`; `waiting` decides nothing, since the session's own background
task will wake it and the next rest decides (AFK-391); anything else stamps
`assembly_failed_at` with a reason, as does the session ending before it rests
(by hand, or found gone by the kick-off sweep's tick: `sweepKickOffs`, every
five minutes, the cadence sweep's settling half, kept when its assembling half
retired). A verdict does not always come:
a turn that ends with no words is never classified (its carried `stalled`
rest, AFK-9176, settles no deck), and a failed classification gives none. So the sweep's tick also settles a deck whose session is live
but has been **quiet** for `ASSEMBLY_QUIET_GRACE_MS` (ten minutes), deciding by
its slides: assembled with any, failed with none (AFK-391). Quiet means idle
with no non-ambient background task live, and `LiveSession.quietSince`, held in
memory, is its clock.
**A past deck's journey slide can hold a recorded clip** (AFK-518, [ADR 0050](../../../../adr/0050-a-demo-clip-is-a-file-under-afk-home-and-the-slide-names-it.md)).
Since AFK-1853 nothing records a new one: `attach_recording` is not served
(AFK-3480), `clip-attach.ts` is gone, and so is its upload path (the runner's
`composeHere`, the upload protocol's `clip` kind, `composedFor`), so what
follows is how a past deck's clip was made. Until then `attach_recording`, a product manager
tool the `rehearsal` agent called itself, took a rehearsal's raw recordings
and built the slide's clip from them. The inputs are each surface's video
with its label, t = 0 in epoch ms and scale (device pixels per logical
pixel: 2 for a web surface, a simulator's `mainScreenScale`, which
`page.afk.sim()` looks up and `page.afk.stop()` hands back), any separate
audio, and each step's start in epoch ms. It lays the surfaces out on one
1920×1080 frame, every one at the same scale per logical pixel
(`clip-layout.ts`, AFK-553), labels each above, turns a simulator's
portrait-framed recording upright stretch by stretch from its `turns`
(AFK-677: a surface that turns gets one box as wide as its widest stretch
and as tall as its tallest, each stretch centred in it; `rotate` instead
fixes one quarter turn for the whole source), mixes
the audio, trims to the steps, cuts stretches that are both still and silent,
and remaps the marks through the cuts. The result goes to
`AFK_HOME/clips/<deck>/<slide>.mp4`, and the raw files are deleted only on
success. The slide records `clip` (length, marks per step, recorded and
deleted times), and `StageSlide.clipUrl` is served with Range by
`/api/slides/[id]/clip`. `createDeck` never carries a clip. An hourly sweep
deletes a held deck's clips 30 days after it was held. A deck nobody sat
loses its clips 30 days after the next deck replaced it. The slide is
stamped, and its length and marks stay.
**The assembler can settle it first, on its own word** (AFK-482). Both assembly
tasks tell the product manager to call `finish_assembly` once the deck is built
and ordered, as its last act before signing off.
It stamps `assembled_at` (`finishAssembly`, the same unsettled guard) and
pushes as a settling rest does, so the rest that follows finds nothing to
settle. It does not compact: a `/compact` queued mid-turn runs before the
sign-off is judged, and a verdict landing while compacting is dropped. So the
session's next rest compacts instead, after its verdict is recorded, or at once
where the classifier returns none (`compactFinishedAssembly`, only while idle,
once per deck by `assembledAwaitingCompact`, which reads the session's
`assembly_compacted` events). It refuses where the session has no unsettled deck or the
deck has no presentable slide, settling nothing; joined or not makes no
difference. It refused a journey with no clip (AFK-519) and a still with no
picture (AFK-537) until AFK-1853, so a deck open when that installed still
finishes. Why: a client product's finished 1 Oct deck failed because its sign-off
closed with an "Only you" list, which the rest rubric reads as `needs_you`;
whether a deck is ready is a fact the assembler knows, not one to infer from
tone. The rest path above is the fallback for an assembly that never calls it.
While it assembles, `record_demo_outcome` refuses it. That is
structural, because in verification an unattended assembly answered its own
slides, which held the deck.
