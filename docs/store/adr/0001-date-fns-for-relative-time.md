<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0001 date-fns for relative time" (2f8f2926-7c55-451b-a855-1debb4a5c7d8); change it there. -->

# 0001 date-fns for relative time

Status: accepted

The app hand-rolled its relative-time formatting: a shared `relativeTime` function whose tiers stopped at days, so anything older read `21d ago`, `180d ago`. AFK-95's byline needed week/month/year tiers, which meant either growing the hand ladder or taking the codebase's first date dependency.

We take **date-fns** (v4), used through the existing `relativeTime` seam: the function keeps its name, signature and export; its body becomes `formatDistanceToNowStrict(new Date(iso), { addSuffix: true })`, with the `just now` floor kept for under a minute. Every surface that renders a relative time ripples to date-fns's long-form words — `21 days ago`, `1 month ago` — knowingly.

Why a library over six more lines of ladder: calendar-aware unit boundaries maintained by someone else, and one canonical vocabulary for every future time surface instead of a ladder that grows a tier per request. The cost accepted with it: the design pass's compact tokens (`3w ago`, `2mo ago`) were **deliberately dropped** — matching them would need a custom date-fns locale bigger than the ladder it replaced, and the long words were judged worth the dependency where the compact clone was not. The strict variant was chosen over `formatDistanceToNow` because it never hedges ("about 1 month ago").

One exception in the counting, not the words: `untilDay` (`src/lib/scheduled.ts`), how far off a calendar day is, counts calendar days under a month with `differenceInCalendarDays` and writes them in the same vocabulary ("in 2 days", "3 days ago"), because strict's rounding flips a day mark at noon rather than at midnight (AFK-785). On the day itself and past a month it is strict again.

Every function is imported from its own entry (`date-fns/formatDistanceToNowStrict`), never the package root, which costs each test file about 0.6 CPU-s (AFK-489; `src/lib/date-fns-imports.test.ts` enforces it).

Do not "fix" this back to a hand-rolled ladder, and do not reintroduce compact tokens without reopening this decision — both directions were considered at the AFK-95 architect grill and rejected.
