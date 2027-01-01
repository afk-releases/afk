<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0011 A viewer is sent the fold, not the log" (cf2042bf-e49b-44a7-b6db-44ad72a22333); change it there. -->

# 0011 A viewer is sent the fold, not the log

`session_events` is the record of a conversation and it is enormous: the worst
session in the database is 22,360 rows, 14.7MB of payload, and the table grows
around 30MB a day. Those 22,360 events fold to **485 items**. The transcript is
thirty times more event than it is content.

*Since [ADR 0047](0047-a-stream-delta-is-deleted-once-its-message-lands.md) (AFK-503), most of
that bulk is gone: a message's stream deltas are deleted once its `assistant`
lands, which removed 87% of the table's rows. The figures above were measured
before that. The log is still what the fold is read from, and what the fold
produces is unchanged. It just no longer holds every token a finished
message streamed.*

**`GET /api/sessions/[id]/stream` leads with one `state` frame carrying the
conversation as it stands, and relays only what happens after it. The fold runs
on the server, in the same `Transcript` class the browser used to run.**
(AFK-139, 2026-09-09.)

Measured on the worst session: 18MB across 22,361 SSE frames in 2.26s became
1.32MB across 2 in 0.12s. In the browser, 491 DOM mutation batches over 1,239ms
became 16 over 295ms — for the identical 481 rendered rows.

## Why the log was the wrong thing to send

The stream replayed every persisted event from `?from=0`, and the browser
applied them one at a time. Two costs, and both of them visible.

The wire is the larger one, and it cannot be argued down: `text/event-stream`
is served `no-transform`, so nothing may compress it. Every viewer of a
four-hour session pulled 18MB, every time it was opened, over whatever
connection it was holding. *(From the `hub` delivery that carried
AFK-14905's change at 00:48 UTC on 24 Dec 2026, the stream is served gzipped, below.)*

The render is the one you watch. The transcript rebuilt itself from nothing —
scrolling, reflowing, images loading — for as long as the events kept coming.

## Why it can move

`Transcript` (`src/lib/transcript.ts`) is a reducer over `SessionEvent`s. It has
no DOM in it and no `"use client"` on it: it was only ever in the browser
because that is where the events arrived. The server runs the same class over
the same rows and gets the same items, so there is one fold and one definition
of what an event means.

## What follows from it

- **In the stream handler, not at a read of its own.** The first cut was a
  separate `GET .../state`, on the belief that Next would gzip it for free. It
  does not — checked against the standalone production build, where the HTML
  page comes back `Content-Encoding: gzip` and `/api/products` comes back raw.
  With neither compressible, one connection wins: the fold and the live relay
  are decided together inside `start(controller)`, synchronously, under one
  seq, so there is no window between them for an event to fall into.
  *Since AFK-141 (19 Oct 2026) route-handler JSON is gzipped:
  Next sets a lone response header as a string, where it once set a
  one-element array that the compression middleware's filter rejected. afk
  patched Next to do so until Next 16.4.6 did it itself (AFK-9138), and
  `src/lib/route-compression.test.ts` holds the behaviour. The
  stream stayed `no-transform` and uncompressed, and one connection is
  still right for the seq reason.*
  *From the `hub` delivery that carried AFK-14905's change at 00:48 UTC on
  24 Dec 2026, the stream is gzipped for a reader that takes gzip: it answers `Cache-Control: no-cache`
  without `no-transform`, so Next's own compression takes it, and Next's
  `pipeToNodeResponse` flushes the compressor after each chunk the route
  writes, so a live event goes out as it is written. A route can't gzip for
  itself, since `sendResponse` drops a handler's own `Content-Encoding`. The
  seeded 10,000-entry exploration's state frame crossed a copy's door in
  2.59 MB where main's took 9.31 MB (23 Dec 2026). The stream route's test
  drives the route through Next's compression to hold this. One connection
  still stands.*
- **A long session's newest rows go ahead of its fold** (AFK-15279). *From the
  `hub` delivery that carried AFK-15279's change at 04:02 UTC on 1 Jan 2027, a page opening from the top a
  session past `FOLD_ABOVE` events, whose fold isn't kept under the redaction
  rules as they are then (`foldKept`), is first sent a
  `tail` event: the rows that the last 300 events fold to on their own
  (`tailOf`, `TAIL_EVENTS`), redacted, slimmed and cut as the fold's rows are.
  The one state frame still follows with the whole conversation and replaces
  them. The time to read, fold and send the whole grows with the session, while
  the tail is one short read: on a copy, ten first openings of the seeded
  10,000-event exploration took 1,416 to 1,928 ms on main and 131 to 230 ms with
  the tail (31 Dec 2026). A tail is rows and nothing else. A fold begun
  part-way can't say what the model, an open question or the agenda is, so
  those, the message box and the live relay wait for the state frame. It
  carries no `id:`, so a reconnect after it still asks from the top. Rows
  take their ids from the seq of the event that made them, so each row has the
  same id on both sides of the swap, a timeline row is
  keyed by that id alone, and virtua's `shift` holds the place being read as
  the earlier rows join in front.*
- **A fold or the events, by how far behind the viewer is** (`FOLD_ABOVE`,
  500). Both doors matter. Arriving at a four-hour session wants the fold; a
  tab returning after ten seconds wants the handful of events it missed, since
  the fold would cost it the whole transcript again to learn what a few
  kilobytes already said.
- **What reaches a browser carries no picture's bytes** (AFK-3672,
  `src/lib/slim-event.ts`). An `sdk` event loses `tool_use_result`, and each
  image block in `message.content` keeps `type`, `source.type` and
  `source.media_type` but not `source.data`. The delta arm, the live relay and
  the kept fold all read events this way, so a snapshot and a delta fold the
  same items, and a secret copied into `tool_use_result` counts once. A
  `read_design` result had made a delta frame of 8.4 MB that a phone never
  opened; slimmed, the route test's 13.2 MB frame is 883 bytes.
- **The fold always reads from the top**, never from where the viewer is. A
  fold is the whole conversation or it is nothing; one started halfway would
  quietly serve a transcript missing its head.
- **Only the fold carries `status`.** It is the arm where no `status` event
  will be replayed to say what the session is doing. A delta must not, because
  the row can be *ahead* of its own events: a message that revived a dead
  session has the browser showing `starting` before the new process has written
  anything, and a row still reading `ended` would drag it back.
- **`Transcript.snapshot()` carries the private maps too.** A fold that cuts
  mid-turn leaves a tool result whose `tool_use` block has not arrived, and a
  half-accumulated input JSON buffer, and the next event off the stream needs
  both to land where it would have. Only the *orphans* of `toolResults` (and of `denials`, its twin for
  auto-mode refusals since AFK-164), though: the map keeps every result it has seen and all but a few have already
  been copied onto their item, so sending them all put 40% on the wire for text
  already in the payload.
- **`effortReported` is state, because the value cannot say.** Null is what the
  dial holds both before anything has moved it and after somebody has moved it
  back to Auto, and the picker has to tell those apart across a fold.
- **`Last-Event-ID` beats `?from=`.** EventSource reconnects to the URL it was
  opened with, so a flaky link would ask `from=0` over and over and be handed
  the whole fold each time, for events it already has.
- **The catch-up renders once**, however many events are in it. `useLiveSession`
  folds a run and syncs after it rather than per event — the other half of the
  visible rebuild, and the half that still matters for a delta of 400.
- **The panel is empty for a moment now instead of filling**, so a wait held
  past 200ms says "Loading transcript…" in the muted slot the "no longer live"
  banner uses. Only with nothing on screen yet: a returning tab is catching up
  on a transcript you can already read.

## What was deliberately not done

~~**No cache.**~~ *Superseded by AFK-730 (11 Oct 2026). On Postgres, the read
became the cost: 8.4k rows a round trip away took 1.32s per open.* The fold is
now kept: `src/lib/fold-cache.ts` holds each session's `Transcript` and the seq
it is folded to, in an in-process LRU capped by size alone, at an eighth of the heap V8 gives the server (`foldBytesOf`, AFK-8997). It also
kept the snapshot JSON it last sent until the `hub` delivery that carried
AFK-11490's change at 00:16 UTC on 30 Nov 2026; from that delivery, it keeps no JSON: a fold reads the log a page of events
at a time (`FOLD_PAGE`) and applies them, and the snapshot is written into
the stream's frame a piece at a time (`foldJsonParts`), each giving the
server's thread back every 10 ms (`FOLD_SLICE_MS`), and the budget counts
twice the stored JSON of the events a fold holds. A fold of a 21,186-event
session held a hub's leader past its lease before. From the `hub` delivery
that carried AFK-11515's change at 00:16 UTC on 30 Nov 2026, a fold holds each tool result to its first
16,000 characters (`RESULT_HEAD`), and its results together to a 128th of
the heap's characters (`foldResultCharsOf`), past which the oldest shrink to
500 (`RESULT_STUB`); each cut result ends with a line saying how many
characters it left out. The results of the tools whose rows read them as
JSON stay whole (`readsWholeResult`), and so does an orphan. The budget then
counts twice the stored JSON less what the fold cut, so a long session's
fold is kept and shared, and `read_session` reads a cut result whole from
the event it came from (`result`). From the `hub` delivery that carried
AFK-14905's change at 00:48 UTC on 24 Dec 2026, the fold's read (`sessionEventRows`) leaves an SDK user
message's `tool_use_result` and its pictures' `source.data` in the store,
cutting them in its statement, and `slimEvent` still reads what it takes,
so the snapshot is the one a whole read makes. AFK-14150's 75.4 MB read
12.2 MB that way, and the budget counts twice the text the read takes. From
the `hub` delivery that carried AFK-15279's change at 04:02 UTC on 1 Jan 2027, a fold asks for the page
after a full one before it applies that one, never more than one ahead, so it
holds up to two pages at once; and a fold made from the top of a log longer
than a page writes one `fold-cache` line to the server's log: the session, its
events, the time it took, and how much of that was the wait on the store and
the redaction. A
later viewer gets that fold extended by
only the events since its seq, one extension per session at a time. An ended
session's log is read once; the next open of that 8.4k-event session took 0.02s.
It is still folded from the top, once, by the same `Transcript`, so nothing
drifts from what a fresh fold would say. A restart drops it, and the next open
reads the log again.

**No windowing of the item list.** 485 items render as 6,587 DOM nodes, which
is a perfectly ordinary page. The cost was never the list; it was arriving at
it 22,360 times. *Still not windowed after AFK-730.* That work batched the live
stream to one render per frame, gave rows stable ids and memoised them, and put
`content-visibility: auto` on them. A 2.5k-row transcript then streams within
the frame budget and opens in one task of about 140ms in a production build.
*Since AFK-1823 (23 Oct 2026) the rows skip only where the browser anchors
scrolling (`@supports (overflow-anchor: auto)`). Safari 26.5 has no scroll
anchoring, so rows growing from their placeholders above the view made the
text jump scrolling up. Anchoring it from script failed on iOS, which scrolls a
touch on its own thread, so Safari lays out every row and opens more slowly
until it ships anchoring.*
Windowing would save that one task, but it would cost browser find, the
transcript's only search, so AFK-715 left it out.
*Reversed by AFK-14903 (23 Dec 2026, on Laurence's call that find need only
reach the rows drawn). From the `hub` delivery that carried AFK-14903's
change at 00:48 UTC on 24 Dec 2026, the transcript draws only the rows near the screen, through virtua's
`Virtualizer` in its scroller (`TranscriptRows`, in `SessionTimelineRows.tsx` at a commit carrying AFK-7847 and in `SessionPanel.tsx` before), one
item a timeline row, since one stretch of the agent's work runs to hundreds
of rows; earlier rows draw from the fold already in the browser as a person
scrolls up, and the `content-visibility` rule is gone. At the seeded
10,000-entry exploration the page then held 554 elements against 38,236, and
opening ran no task over 50 ms in headless Chromium, against 465 ms. The
fold still arrives whole in the one state frame.*

**The items are not persisted.** Folding on read keeps `session_events` the
single source of truth, so a change to what an event *means* — and
`transcript.ts` changes often — takes effect on the next open rather than
needing a backfill.
