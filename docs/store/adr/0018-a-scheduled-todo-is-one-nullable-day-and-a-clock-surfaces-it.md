<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0018 A scheduled todo is one nullable day, and a clock surfaces it" (d94aee92-4455-4f75-948f-97db4731fac2); change it there. -->

# 0018 A scheduled todo is one nullable day, and a clock surfaces it

Status: accepted

Some intent only becomes work on a known date. The case that forced this was renewing an APNs certificate a month before it expires, a year out. Filed as a plain todo, it sinks down a ranked list for a year, and a todo nobody can see until its day is exactly the one nobody opens a page to find. (AFK-153)

A todo carries **`surfaces_on`**, a nullable `YYYY-MM-DD` day. An open todo with a day is **scheduled**: it is not work yet. On its day, a background sweep clears the day, puts the todo at the top of its list, and sends a push. After that, it is an ordinary todo again.

## Not a third state

A todo is still `open` or `closed`. "Scheduled" is the column read beside `state` (`isScheduled` in `lib/scheduled.ts`), the same way "on Activity" is `on_activity_at` read beside it ([ADR 0002](0002-activity-is-one-nullable-column-on-todos.md)). A `scheduled` state was considered and refused. The entity model's "nothing between open and closed" is load-bearing. A third state would have to be threaded through every close, reopen and search that already speaks two, and all of them would need to learn it. A CHECK holds the one combination nothing could mean, a day on a closed todo, and the shape of the day.

Every surface that means "what is next" sets scheduled todos apart:
- the board's third half (Open · Scheduled · Closed)
- `list_todos`' separate `scheduled` array
- the briefing's count
- the product list's open count

A scheduled todo keeps whatever rank it had. Its rank means nothing until its day. *(Since [ADR 0101](0101-a-todos-place-is-when-it-was-filed-and-rank-retires.md) there is no rank: a surfaced todo, like every todo, keeps its filing place.)*

## Surfacing is a write, on a clock

The day is cleared by a timer (`lib/surface-sweep.ts`), not derived at read. This is [ADR 0004](0004-a-background-sweep-retires-done-cards.md)'s argument over again: a fact that becomes true on a clock should not wait for an audience. It matters more here, because the push must fire whether or not anybody is looking. Surfacing is also a real change, not a view. The todo moves to the top of its list, as reopening moves one, because it has just become current.

The sweep runs **once at boot and then every five minutes**, started from `instrumentation.ts` rather than on a first request as the Done sweep is. A day that came while the platform was down surfaces when it is back, and the push then says the todo *was due* on that day instead of pretending it is today. Days are read on the board's calendar (`board-calendar.ts`: `AFK_TIME_ZONE`, London's where it names none, never the process's zone), so a todo surfaces just after the installation's midnight, on a hub running in UTC as on a Mac; the browser's Schedule picker cuts its Today and Tomorrow from the same zone, which the root layout writes on `<html>` (AFK-2778). The push carries a day's TTL rather than the session pushes' hour, so a phone that is off overnight still hears.

## Every act that makes it current clears it

Surfacing is taking the day off, whoever does it. Four things do:
- the sweep, on the day
- **Surface now** in the pane, or `update_todo` with `surfaces_on: null`
- **Start**, because working a todo makes it current. `setTodoOnActivity` clears the day and moves the todo to the top, in the store, so every Start agrees.
- closing

Chat leaves the day alone, since talking about a todo is not working it. Rescheduling changes the day and leaves the rank.

"After today" is checked by the callers (`surfacesOnProblem`) and not by the store, because "today" is a clock's answer. A todo that is work today is simply open.

## Consequences

- `add_todo`'s `surfaces_on` is described as being for "not actionable before", never for a deadline you could start on now. The likely misuse is hiding lead time.
- A session's tool schemas are fixed at spawn, so sessions started before a release carrying this cannot schedule anything.
- Nothing records that a todo *was* scheduled once it has surfaced, except its body.

**Amended by AFK-661 (9 Oct 2026):** todo Chat is gone, so the line about Chat leaving the day alone describes nothing now; every todo session is a Do, and starting one clears the day.
