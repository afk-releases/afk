<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Journeys: the record and its results at landing" (5f2384eb-98dd-4dc8-a34e-93b790f15be6); change it there. -->

# Journeys: the record and its results at landing

## The record

A journey's record is afk's, in the store (`journeys`, `src/lib/store/journeys.ts`, type `Journey` in `domain/journeys.ts`):

| Field | What it holds | Who writes it |
|---|---|---|
| `ref` | Minted from the counter todos, epics and explorations share (`identity.allocateRef` on the product's prefix), so a journey's ref never names anything else | `add_journey` |
| `product_id` | The product it is a journey of | `add_journey` |
| `title` | What a person does, as its row reads | `add_journey`, `update_journey` |
| `roles` | Who does it, by short name (Manager, Guest, On-call engineer), the one it starts with first. At least one, at most 8, each at most 30 characters; a name given twice in any case is kept once. There is no persona object: a role is only the names journeys carry | `add_journey`, `update_journey` |
| `why` | One line on why it matters, at most 300 characters | `add_journey`, `update_journey` |
| `state` | `being_built` (its test is switched off), `complete` (switched on and passing on main), `retired` (a person retired it). A new journey is being built | `being_built` → `complete`: only the lander, through `completeJourneys` (`src/lib/store/journey-runs.ts`), once a landing lands with its test reported passed or flaky (AFK-1852), or with the landing todo's own Accept of a recording of it counted at the branch head, where the landed commit declares it (AFK-9584, `acceptedComplete` in `journeys-gate.ts`): the route for a journey whose fast check runs on a schedule and so has no result at landing. A let-through completes nothing, since its recording failed. `retired`: a person's Retire on the journey's page (AFK-1856, `retireJourney`), through `POST /api/products/<id>/journeys/<ref>/retire`, a person-only route that refuses a session's token, a driver and a machine, and records an Audit decision of kind `journey`. Nothing writes a journey back to being built, nor a retired one back |
| `creator_session_id` | The session that added it | `add_journey` |

From the `hub` delivery that carried AFK-12525's change at 05:47 UTC on 2 Dec 2026, a person's yes to a milestone's slide adds and rewrites journeys too, with `slide_id` and the yes (`yes_*`) ([the sitting](../../sessions/lifecycle/finishing/the-self-serve-sitting-and-its-slides.md)).

## Its results at landing

`journey_runs` (`src/lib/store/journey-runs.ts`, AFK-1852) keeps each journey's test as one landing's checks left it: the journey, the landing, the commit those checks ran on, the check its `fast` names, and the result (`passed`, `failed`, `flaky`, `skipped`, `absent` or `unread`). It also keeps (AFK-3504):
- `steps`: the test's named steps, as a JSON array of the titles of its top-level `test.step`s in its last attempt. At most 100 are kept, each cut at 300 characters, with control characters read as spaces. Only Playwright's report carries steps, so a JUnit or Jest-format report leaves this null, as does a test that didn't run.
- `fix_ref`: for a `flaky` result, the ref of the fix todo that took its test's sighting (AFK-3086's `recordFlakyTests`), matched to the journey's test as its result is (`fixTodoOf`).

There is one row per journey per landing, and a landing whose checks run again after main moved keeps its last. A row is written whether the landing lands or not, so a result is on main only where its landing landed: `journeysOnMain` reads each journey's newest such result. How the results are read, and the gate they feed, are in [`.afk/journeys.yaml`](../../checkout/afk-journeys-yaml-how-a-repo-runs-its-products-journeys.md).
