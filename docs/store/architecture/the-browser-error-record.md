<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The browser error record" (8a61a95d-b106-4b49-a552-80fe229bda79); change it there. -->

# The browser error record

What throws in a person's browser reaches afk's store, grouped by fault (AFK-2872, part P1 of the plan for epic AFK-2866). Before it, nothing in afk saw a browser throw: Next's built-in "This page couldn't load" page was the only trace.

## Who writes it

- **`BrowserErrorRecorder`** (`src/components/BrowserErrorRecorder.tsx`) is mounted once in the root layout, just inside `StatusProvider`, so a report can name the server's build the page last saw. It listens on `window` for `error` and `unhandledrejection`.
- **`reportBrowserError(kind, thrown, digest?)`**, exported from the same file, is how an error page reports what it caught: `src/app/error.tsx` reports `page`, and `src/app/global-error.tsx` reports `app` (AFK-2873).
- A page load sends **at most 5 reports, and each fault once** (by `faultKey`). The recorder's state lives on `globalThis`. Every send is fire and forget, and a report that fails is lost, never retried.

## What a report says

The rules are in `src/lib/browser-errors.ts`. A report carries:
- the kind: `page`, `app`, `window` or `rejection`;
- the error's name, message and stack;
- Next's digest, where an error page got one;
- the route as `routePattern` writes it;
- the build baked into the page, and the server's build the page last saw;
- the viewport class, and whether the page has been hidden since it loaded.

No person, agent or address is sent or stored.

## The route

`POST /api/browser-errors` is `r("read", ANYONE)` in the route manifest, as `/api/usage`'s POST is. It:
- reads the body through a bounded reader and refuses one past 16 KB with 413, before parsing;
- validates each field (builds and digests are short tokens), answering 400 otherwise;
- cuts the message to 1,000 characters and the stack to 8,000, and redacts name, message and stack with `redactText` and `currentRules()` before anything is stored;
- writes the route again through `routePattern`, so no id reaches a row whatever the caller sent;
- marks the report automated where `isAutomated` reads the user agent as software's. A session's Playwright throws are kept, marked, so a Do can read what its own browser hit. Readings of people's errors leave them out.

## The table

`browser_errors` (migration `20261101233024_browser-errors.sql`, store module `src/lib/store/browser-errors.ts`):
- **One row per group**, keyed by build, route, kind, fingerprint and automated. Each row holds a count, `hidden_count` (throws on a page hidden since it loaded), `behind_count` (throws where the server's build differed from the page's), first and last seen, and the first throw's redacted sample.
- **The fingerprint** is a hash of the error's name, its top stack frame with the origin taken off, and its message with URLs, UUIDs, quoted strings, hex runs and digits normalised out. One fault naming ten different ids is one group.
- **A build holds at most 500 groups.** Past that, a throw counts in the build's overflow row (kind, route and fingerprint `overflow`, no sample), one for people's browsers and one for automated ones. A throw of an existing group is one quiet UPDATE. A throw with no group yet decides the cap inside the store's transaction, so two at once can't pass it. The build is the client's own token, so the cap holds per build name, not over the whole table.
- Writes are quiet (AFK-503): no page reads the table.
- `history-grants.sql` names it `readable`, so only afk's own sessions read it through `query_history`. A sample can carry board content from any client.

## Retention

The browser errors sweep (`src/lib/browser-errors-sweep.ts`, in `clocks.ts`) runs hourly and deletes groups last seen over 30 days ago, in one DELETE on `last_seen`'s index. From the `hub` delivery that carried AFK-14930's change at 17:45 UTC on 23 Dec 2026, the same clock then deletes every `page_waits` row recorded over 90 days ago (`sweepPageWaits`), in one DELETE on `idx_page_waits_at`, as [The page-wait reading](the-page-wait-reading.md) says.

## Who reads it

Nothing on a page reads a sample. Two readers, both AFK-2873's:
- **`read_browser_errors`**, served to the ops manager and tech lead of product afk alone (`Seat.platform` in `harness-mcp.ts`): an install's throws by kind, route and kind of browser, its 20 most thrown groups with their samples, and its Q5 browser reading. A role on any other product is never served it.
- **Q5's browser reading** ([Q5's browser reading](q5s-browser-reading.md)), which counts people's `page` and `app` throws of a build. An overflow row counts in neither, since it can't say each throw's kind.

afk's sessions also read the table with `query_history`.
