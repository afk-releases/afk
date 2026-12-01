<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The UI usage record" (ab09b763-b400-4ea5-b237-74239cf18bd3); change it there. -->

# The UI usage record

afk records which UI surfaces the person uses (AFK-660), so a cut like TODO-73's is made on evidence. Everything else in the store records what sessions do. This is the only table about clicks.

## What a row says

`ui_usage` (migration 93): `at`, `kind` (`view` | `action`), `route`, `action` (null on a view), `viewport` (`phone` below `md`/768px, else `desktop`). It never holds an id, a title or anything else a page shows.

- **Route** is a pattern (`routePattern` in `src/lib/usage.ts`). The segment after `p` or `c` (a product's or client's slug) becomes `[slug]` (AFK-834), the segment after `products`, `clients`, `docs` or `sessions` becomes `[id]`, and after `todos` it becomes `[ref]`. Any other segment with a digit becomes `[id]`. A view param (`tab`, `list`, `by`, `show`, `kind`) keeps its value when that value is a word. Every other param keeps only its key. So `/p/afk/docs?doc=<uuid>` is stored as `/p/[slug]/docs?doc=*`, and `/p/afk/todos/AFK-12` as `/p/[slug]/todos/[ref]`.
- **Action** is `<role>: <name>`. The role is `menu`, `button`, `tab`, `switch`, `checkbox`, `option` or `select`. The name is chosen in this order:
  1. the control's `data-usage`, as written;
  2. its `aria-label`;
  3. its visible text.

  Refs in the name become `<ref>` and digit runs become `#`. A label over six words or forty characters is taken for content, and only the role is recorded. A select and its options are named by `aria-label` only, because their text is the chosen value.

## Who writes it

`UsageRecorder` is mounted once in the root layout, inside its own `Suspense`.
- It holds **one capture-phase click listener** for menu items, buttons, tabs and selects, so a new control is recorded with no wiring. Links are not actions: where a link goes shows up as the next page view.
- It records **a page view each time the route pattern changes**. Picking another doc rewrites `?doc=` but keeps the pattern, so it is not a new view. A reload counts as a view.
- It sends `POST /api/usage` with `keepalive` and does not retry.

**A write from software is kept nowhere** (AFK-2470). `POST /api/usage` answers a script, a headless Chromium or a session's browser (`isAutomated` in `automated.ts`, the rule route timings reads too, by user agent) with the same 204 and writes no row, so the table stays a record of people. A session's browser on the board's Mac carries `afk-session` on the end of its agent (`screens.ts`), and its clicks are already in its transcript, to the second. Rows from before that install, or from a session started before it, may still be a session's Playwright browser posing as a desktop person.

The insert uses `prepareQuietly`, so a click does not nudge open pages to refetch.

**Adding a control whose label carries a name** (a product's, an account's, a shell's, a row title), give it a fixed `data-usage`. StatusBar's *Open {product}*, the account and repo `⋯` menus, the shell tabs and Stage's slide picker already have one.

## Reading it

`GET /api/usage?from=&to=` (ISO instants, both optional) returns counts per kind, route, action and viewport, with first and last seen, most used first (`usageCounts`). For other cuts, query the table directly on a copy of the board. There is no screen for it.

Rows start on the real board from the first install that carries 9a1abc7. Before that install only the integration tier records, and its board is wiped whenever it is re-seeded (since AFK-905, only when the seed changes, is a week old or is asked for).
