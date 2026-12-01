<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0040 Explorations are one global screen, and the per-place tabs are gone" (c131b960-c5e1-405c-abc4-62a68f6f4ba6); change it there. -->

# 0040 Explorations are one global screen, and the per-place tabs are gone

Status: accepted. Amends [0026](0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md)'s "Where explorations are now". Not a revival of [0013](0013-explorations-are-on-activity-and-leave-it-at-read.md). Landed as AFK-323.

## What was decided

- **Every exploration is on one screen, `/explorations`.** It is the column a product's Explorations tab was — composer, Open / Ended (Open · Delivering · Done since AFK-1591), rows, the selected transcript beside, the details pane behind its toggle — fed by every active product and every client at once. **One flat list, newest first by birth** ([0301's rule](0013-explorations-are-on-activity-and-leave-it-at-read.md) — `orderExplorations`, unchanged), not grouped by place.
- **Each row's band says where it belongs**, right after its ref: the product's name, or the client's behind a briefcase. `Exploration` gains a `where` of `{ id, name, altitude }`.
- **The composer asks where.** A `WherePicker` leads its footer, ahead of the model: products grouped under their client, `All of <client>` last in each group. It remembers the last place *started in*, follows the filter when the filter narrows to exactly one place, and on first use reads `Choose where…` in peach with Start off. Never a silent default.
- **The filter mirrors the picker** — same rows, same grouping — multi-select, in `?product=` and `?client=`.
  - **Amended 12 Oct 2026, AFK-829:** the filter is gone, and the switcher's scope does its job. `/c/<client>/explorations` shows a client's own explorations and its live products'; `/p/<product>/explorations` shows one product's. The picker follows the scope, and old `?product=` / `?client=` links redirect to the scoped path.
  - **Amended 20 Oct 2026, AFK-1594:** a search sits under the chips (`BacklogSearch`, in `?q=`). The server answers it over the whole scope (`explorationsMatching`): its words are ANDed, and each matches an exploration's title, first prompt or own ref, the refs of the todos it filed and the epics it made, or the name of a product it made. A word that is a whole ref matches only that ref. It narrows all three lists, and the chips count its matches (`found`) while the header counts the whole scope. Open still comes whole, with `unmatched` naming the rows the search leaves out. The box writes `?q=` at every key, but the endpoint only sees the words once typing has paused for 250 ms (`useSettled` in `src/hooks/use-settled.ts`, which Todos' search shares), and an emptied box clears at once (AFK-1727).
- **The product page's Explorations tab and the client page's Explorations entry are gone, with nothing in their place** — no link, no count. A product's explorations are read by narrowing the global filter to it.
- **The rail gains a row after Activity**, with a peach count while any exploration needs a human; a phone gains a fifth tab, `Explore`, before Settings.
- **Archived products' explorations leave the list and stay reachable.** `GET /api/explorations?session=<id>` includes that one row whatever its product's status.

## Why

0026 took explorations off Activity and sent them back to their own page's tab, and said "that list is unchanged". What it did not weigh is that the list was *per place*: seeing what you had going meant visiting four products and a client in turn, and starting one meant navigating to where it belonged before you could type. Backlog and Activity had already established that the cross-product view is where the work happens. This is the same move for the third thing the platform holds.

The tabs go rather than staying as a filtered link because two ways in is two things to keep in step, and the rail leads here from every page.

## Consequences

- `listExplorationSessions()` is restored to the store — the read 0026 deleted. `explorationsFor(altitude, attachId)` is replaced by `listExplorations(openId?)`, and `explorationPlaces()` feeds the picker and the filter.
- **Do not resurrect** `explorationsOnActivity`, `explorationPlacement` or `?exploration=`. This is a directory of conversations; the board is still the todos a human put on it.
- `GET`/`POST` on `/api/products/[id]/sessions` and `/api/clients/[id]/sessions` are deleted, along with `openExplorationCount` and the `openExplorations` field on `ProductDetail` and `ClientDetail`. `POST /api/explorations` takes `{ altitude, attachId, … }` and dispatches.
- `hrefForSession` resolves both product and client altitude to `/explorations` (since AFK-829, at the owner's scope: `/p/<slug>/explorations` or `/c/<slug>/explorations`), so the bell, push notifications, `/sessions/[id]` and AFK-xxx refs land there. `?tab=explorations` on a product page falls back to Overview rather than 404ing (since AFK-834, `/products/<id>?tab=explorations` redirects to the product's Overview, `/p/<slug>`).
  - **Amended 10 Oct 2026, AFK-701:** a standing role's session (`isRoleJob`) is the exception. `hrefForSession` sends it to its role's tab on the product page (`roleHref`; since AFK-832, its manager's own page, `/p/<slug>/<manager>?session=<id>`), and `listExplorations` leaves it out of the list and its counts.
- The architecture-pass button POSTs the session itself and navigates to `/explorations?session=<id>` (since AFK-832, from the Tech lead page, by way of `/sessions/<id>`). `Explorations.tsx`'s prefill machinery — `prefill`, `onPrefillUsed`, `launchedRef` and its Strict-Mode double-start guard — is deleted: it existed only to hand a prompt across a tab switch inside one page.
- `SessionComposer` gains a `where` slot and a `blocked` flag; its footer is now picker, model, gap, attach, start.
- `WherePicker` was shared with Backlog's Add todo dialog (AFK-324) through a `clients` switch, an optional `meta` per product row and a replaceable trigger. The dialog went with hand-written todos (AFK-662, 9 Oct 2026); the composer is now its one caller, and the switch and `meta` remain.
- **The per-session event reads stay per-session.** 0026 counted losing them as a benefit and AFK-323's brief said to batch them. Measured instead, on a real 379MB board (118 explorations, 353,091 events), median of twelve runs: `lastEventAtBySession` 0.23ms as a loop against 1.23ms batched; `firstPromptBySession` 0.34ms against 5.49ms. The loop seeks `(session_id, seq)`; the batched forms scan. It is not the number of ids that decides it.
  - **Amended 11 Oct 2026, AFK-721:** that measurement was SQLite's, where a statement is a function call. On Postgres each statement in the loop is a round trip, so the Postgres store asks both as one LATERAL statement: still one `(session_id, seq)` seek per session, in one round trip. The SQLite store keeps the loop.
