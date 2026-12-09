<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The hour's ceiling tells a Do before it parks it" (407fa906-d14a-4773-aeee-65d07dcc29de); change it there. -->

# The hour's ceiling tells a Do before it parks it

A part of [The rest verdict: why a session stopped](the-rest-verdict-why-a-session-stopped.md), whose bullet *`waiting` is believed for an hour* describes the ceiling's lift and its park of a Do (AFK-569, AFK-2973).

From the `hub` delivery that carries AFK-13477's change, the ceiling's first firing on a Do it would park neither lifts nor parks it. It sends the Do one platform message (`ceilingToldMessage` in `preambles.ts`), recorded as a `ceiling_told` event and shown in the transcript as "… waited an hour on a background task · told before afk parks it". The message says the Do has waited an hour on its own background task, asks it to read the task's output and stop a task that hangs or finished without telling it, to leave a task still making progress running, and to wait on anything else with `wait_for` or `rest_until`, and says that afk parks the session if it is still waiting an hour from then, the task ending with the park. With no lift, no `needs_you` rest is written and nothing reaches the Inbox.

- **The clock starts again at the telling** (`waitingSince` in `rest-holds.ts`), so a rest the reply carries gets a whole `WAITING_CEILING_MS` more, as does a rest judged afresh.
- **The told mark** (`ceilingTold` in `HoldState`) is cleared only where a rest stops waiting on a real task (`armCeiling`), never by a turn beginning. So a peer's message every few minutes, each starting a turn whose rest is carried, can't tell a hung task's Do again and again; the next firing lifts and parks it as before. A hung task so holds a Do slot two hours rather than one.
- **Across a restart** the mark is read back from the log: a `ceiling_told` written since the session's newest `rest` that waited on no real task (`askNudgeRecord` in `store/sessions.ts`, passed on the `adoptedNudge` event). A Do told before an install is parked at the next firing after it, and one never told is told.
- **A Do whose own sandbox copy holds it** is parked on that copy, or rested beside a ready one, at the first firing, with no message (`sendCeilingTold` calls `parkedOnOwnCopy` first in `session-turn-ends.ts`), since that park puts nothing in the Inbox.
- **What it spares** is what the park spares: a turn the user started, a Do another Do is asking, any job but Do, and a todo no longer open. Those keep the lift alone, as every other job does.
- The Inbox reads a turn the message started as "Resumed by afk's nudge" (`stuck-history.ts`).

**Why.** AFK-12980's Do, resting on its own whole suite run on 4 Dec 2026, answered peers' messages "No overlap. Waiting." and was parked by the ceiling straight into Laurence's Inbox as "Parked, nothing will wake it" (AFK-13477).
