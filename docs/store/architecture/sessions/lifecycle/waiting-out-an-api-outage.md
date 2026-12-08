<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Waiting out an API outage" (374a3813-2e00-462c-8613-9a0022c826f3); change it there. -->

# Waiting out an API outage

## Waiting out an API outage (AFK-96)

When Claude.ai is down, a turn dies to an API error and reaches `result` like
any other turn — so the session used to park on `idle` and buzz your phone,
having asked nothing and having nothing to say. The only thing that moved it
was a human typing "Please continue". The platform now types it instead.

**The failure looks like three things from three distances**, and only the
third is the platform's business:

1. The CLI retries **inside** a request on its own, announcing each attempt as
   a `system/api_retry` message. Roughly a minute of this. Deliberately not
   surfaced in the transcript — it is noise on every blip, and the outer line
   below is the one that matters.
2. Once those are exhausted it emits a **synthetic assistant message carrying
   an `error` kind**, whose text is the `API Error: 529 …` line you see. That
   message almost always ends the turn — but not always: a Mac that sleeps
   mid-response gets one, and the CLI can then carry on working and end the
   turn on an ordinary success (AFK-483). So the signal is the error on the
   *last* main-thread assistant message before the `result`, never any
   error seen during the turn.
3. A **`result` follows** — subtype `success`, because the request pipeline
   completed; `is_error: true`, `api_error_status: 529` and
   `terminal_reason: "api_error"` are what say it completed badly.

One thing happens before that decision: **the turn is charged to the spend
ledger** (AFK-315), because an outage result carries a cumulative
`total_cost_usd` like any other and the money was spent whether or not the
platform retries. So a `result` is accounted at the moment it arrives, ahead
of anything that can take the message over
([ADR 0039](../../../adr/0039-spend-is-a-ledger-of-deltas-written-at-the-turn-boundary.md)).

`pump` holds the failure from (2), its kind and its text (`turnFailure`), and
decides at (3). Every main-thread assistant message overwrites what it holds,
so a turn that recovered reaches its `result` holding nothing. A subagent's
messages, which carry a `parent_tool_use_id`, neither set nor clear it. At the
`result` it is read once (AFK-2048): the pure `turnFault` in
`src/lib/api-retry.ts` returns the account's stamp or clear, whether to retry
and the line the session says, and `noteAccountAuth` and `beginApiRetry` are
two effects of that one answer. A cell's gateway refusing the call itself
(a message starting `afk: `) is one of its rows: no stamp, no retry, and a
line naming the cell (AFK-1888). The module is kept pure in the manner of
`preambles.ts`, importing only the domain's words for a provider, so it can be
exercised over every error kind the SDK defines without a database, a process
or a clock:

- **Three kinds retry**: `server_error`, `overloaded`, `unknown`. Everything
  else the SDK can report — auth, billing, `account_on_hold`,
  `invalid_request`, `model_not_found`, `max_output_tokens` — will still be
  true in four hours, so retrying only hides the stall for the afternoon.
  `rate_limit` is not retried either: on a subscription it is the
  account's usage window, which clears at a reset, not within a minute.
- **From the `hub` delivery that carried AFK-12823's change at 13:47 UTC on 4 Dec 2026, a request the
  provider refused is never retried, whatever its kind.** Before it the hub
  retried a 4xx labelled `unknown` for four hours. Since then `turnFault` reads
  the turn's HTTP status once (`failureStatus`: the result's
  `api_error_status`, else the number on the `API Error: NNN` line) and
  carries it on the fault, where `beginApiRetry`'s `retry_scheduled` reads
  it. A status from 400 to 499 other than 408 (a timeout) and 429 (a paid
  account's throttling) is not retried (`refusedStatus`), since the retry
  sends the same conversation to the same refusal: Bedrock's `400 invalid
  base64 image data` reaches the CLI labelled `unknown`, the kind a dropped
  connection gets. After the gateway's own answer, a refused credential, a
  money refusal and a usage window, each read as before, such a turn says
  "⟨provider⟩ refused this conversation with a ⟨status⟩: ⟨its words⟩. Sending
  it again meets the same refusal unless what it refused has changed, so afk
  has not retried it." as an `error` row, on an account or none ("The model
  provider"), and the session goes `idle` with the buzz at once. The scripted
  CLI's `apiError` step makes such a turn on a copy.
- **A subscription's usage window waits for its reset** (AFK-1230,
  `usage-limit.ts`). The turn that ends on `rate_limit` reads the reset off
  the account's own readings: the latest `rate_limit_event`'s full windows,
  else its refusal's `resetsAt`, else the stored readings, else an hour.
  `noteAccountAuth` then stamps the account until the reset
  (`accounts.usage_limit_until`) and marks the session
  (`sessions.limited_until`, an `account_limited` event). A Do rests on its
  todo until the reset, `for: "blocked"`, with "waits on ⟨account⟩'s usage
  window, until ⟨time⟩" as its why, and its process ends, as `rest_until`'s
  does. Any other session stays live, its rest written by the platform as
  `waiting` on that line rather than judged, so no verdict reads it as
  stalled or asking. It gives back what it leased on the Macs, as a process
  ending does (`giveBackMacs`, AFK-2072): its simulators shut down and are
  kept, and its printers and tills go back to whoever waits. A
  `macs_given_back` event records what went, and its next turn is told once
  (`macsGivenBackNote`). Its simulators come back on its first `idb` or
  `simctl` call. Its printers and tills come back only when it opens them
  again. The pick passes the stamped account over, so a pool
  with another account with room carries on (AFK-2754). Where its whole pool
  is held, the Inbox lists the account once (kind `limit`), and the ready
  sweep holds that work until an account in the pool comes back, then lifts
  the stamp, revives the Dos as due rests within the caps and tells
  everything else the window has reset (`wakeAfterLimit`, reviving one that
  ended). A turn on the account that succeeds lifts the stamp and the mark
  sooner, and so does a move off the account (AFK-2657). A result of no
  turns (`num_turns: 0`), such as one a background task's notice ends just
  after the limit, reached no model and lifts nothing (`turnFault`,
  AFK-7651). Each tick, `markHolds`
  (`limit-marks.ts`) reads every mark against the pick for its session's
  next spawn: its level's pool, with the warm rule. Where that is another
  account, the mark holds no longer, whichever way the move came: the pool
  passing the spent account over, its pool changing, or the product moving
  to another client. Where the whole pool is held, it holds, and a Do's
  window rest is brought forward to when the pool's first account comes
  back. From the `hub` delivery that carried AFK-13269's change at 18:33 UTC on 8 Dec 2026, a mark holds too where the scope of the session it marks can't be read, and its window rest stays, since nothing picks for it (`unlessScopeUnread` in `session-pick.ts`); `bringClearedRestsForward` and `moveOffOldPicks` skip such a session and go on to the rest. A Do whose window rest still sits at its mark's reset, and whose
  pick has moved, has that rest brought forward to now before the survey
  (`bringMovedRestsForward`), so it is revived on that tick. A Do whose
  window rest outlived its mark, still resting at the reset its newest
  `account_limited` event names with no mark left, is read the same way
  with that event standing in for the mark (`bringClearedRestsForward`,
  AFK-7651): any account the pick gives, the one it was marked on included
  once nothing holds it, brings the rest to now, and a wholly held pool to
  when its first account comes back. Anything else is
  woken on the new account (`limitMovedMessage`). A live, idle process still
  spawned on the old account is not told in place. Its input closes, its
  process is taken (`takeProcess("account")`) and it is revived, so its next
  turn goes to the new account. What is held with it is kept through that
  stop.
- **A flat 60 seconds, not backed off.** The thing backoff protects against is
  absent: a failed request bills no output tokens and counts against no quota,
  so a growing delay only buys a longer wait after the API returns.
- **240 attempts — four hours — then it hands the session back**: `idle`, and
  the same buzz it gave before AFK-96 existed. The cap is about *visibility*,
  not cost. A session retrying silently overnight is one you never learn
  about, and reaching the cap is itself the signal that the failure is not the
  one this module thinks it is. The count is consecutive, so a session that
  recovers gets the whole budget again.

**A 529 arrives as kind `server_error`, not `overloaded`.** Verified against
2.1.241 by pointing a real session at a stub API that returns 529: both errors
AFK-96 quotes come through under the one kind. `overloaded` is carried anyway,
so a CLI that starts using it does not silently stop being retried.

**The nudge never writes a `user_input` event.** It goes straight onto the
input queue rather than through `sendUserMessage`, because `user_input` means
the human spoke and every consumer downstream reads it that way — and four
hours of outage would otherwise leave 240 bubbles in the transcript claiming
you typed something you never typed. What the transcript gets instead is one
italic `info` line per attempt, composed in `transcript.ts` from a
`retry_scheduled` event: `api error · 529 server error · retrying in 60s
(1/240)`. Running out of budget is the exception and lands as an `error` row,
because that is the one part a human has to see.

**Four things cancel a pending retry**, and each is a case that would
otherwise strand something:

- **You typing.** You are doing by hand what the timer was about to do, and a
  nudge arriving forty seconds into your instruction is noise. `retrying` is
  deliberately not `busy` in `session-client.ts`, so the composer is open and
  taking over needs no stop pressed first. Your message also resets the
  budget.
- **End.** `endByHand` drops the timer along with the pending permission.
  End also **asks first** on `retrying` — the one press that turns a
  recoverable outage into a session that never came back.
- **`endAfterTurn`.** A session that asked to finish is not kept alive for
  four hours chasing a sign-off nobody is waiting for; its todo is already
  closed, and it would read as in flight for the whole outage. `retrying` is
  the second shape of "no result is coming" and takes the same immediate close
  `idle` does.
- **The stream ending**, in `pump`'s `finally` — a timer counting down towards
  a queue nothing is draining, holding a dead session in memory for four
  hours.
