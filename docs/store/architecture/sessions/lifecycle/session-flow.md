<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Session flow" (d6dfafba-c249-45ab-ac4a-cc9abec6815a); change it there. -->

# Session flow

## Flow

```mermaid
stateDiagram-v2
    [*] --> starting
    starting --> running
    running --> awaiting_permission: escalated tool call
    awaiting_permission --> running: allow/deny
    running --> idle: result
    idle --> running: new message, or the CLI starting a turn itself
    starting --> idle: nothing queued
    running --> retrying: result died to an API error
    retrying --> running: 60s up, or you typed
    retrying --> idle: budget exhausted
    retrying --> ended: End pressed
    idle --> compacting: CLI status compacting (a queued /compact)
    running --> compacting: CLI status compacting (auto)
    compacting --> idle: CLI status null, began at idle
    compacting --> running: CLI status null, began mid-turn
    idle --> compacting: a Do of 200k+ resting long, finishing with its input open (AFK-5687)
    compacting --> ended: compact_result or the 3-minute cap closes the input, and the stream ends
    compacting --> running: a person's message or Start stops it, and is heard
    running --> ended: stream end
    idle --> ended: End pressed
    running --> error: the CLI died
    starting --> error: the spec or the spawn threw
    ended --> [*]
    error --> [*]
```

**End during `starting` has two windows, and `start()` checks both.** While
the spec is being built there is no process yet, so `start` returns before
spawning. While the adapter is spawning (about half a second, and over a second
when the login shell has to be probed first: `recentShellEnv()` reuses an
answer under 30 minutes old, AFK-1413) the press finds no query to reap, so `start` reaps the one that
lands. Without that second check it went on to rest on `idle` over `ended`,
leaving a CLI that a second End could not reach: `endByHand` runs once
(AFK-244). A todo Chat, pressed and then thought better of, was the mode that
hit this before AFK-661 retired it.
