<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Metrics' Code health section" (8a7430ce-ec2a-4d00-99b2-eff7e5a4a83f); change it there. -->

# Metrics' Code health section

From the `hub` delivery that carried AFK-11279's change at 09:23 UTC on 28 Nov 2026 (the code-health plan's C4, drawn in the design *Metrics: Code health*), Metrics has a seventh section, *Code health*, after Verify and before Asks, anchored `#code-health`. Its parts, as that delivery carries them:

## What it reads

From that delivery, `codeHealthOf` in `src/lib/metrics-code-health.ts` works the section out for the six weeks Metrics shows, from three records, each a store read in `src/lib/store/code-health-readings.ts`:

- **The share and what was set aside**: `codeHealthLandedBetween`, the `code-health` runs of the landings that landed in a range, each with its counts by reading name (AFK-11276's `functions new or changed`, `functions with a smell`, `functions a commit body explains`, `files not read`), or none where the reading kept none. Until the `hub` delivery that carried AFK-11460's change at 08:12 UTC on 30 Nov 2026 it returned a row for every such run, so a landing whose train ran the check again counted each time; from that delivery a landing counts once, from its newest passed run that kept readings, or its newest unread run where none kept any. A landing is sought through the index on its repo, from `LANDED_SLACK_DAYS` (a week) before the range. `landedWeek` sums a week, and takes its share from `cleanShare` (`share.ts`, AFK-11276), the share's one decider; a run whose reading didn't finish counts apart (*had no reading*), and one kept before the count began counts nowhere.
- **Refused for code health**: `verifyAsksBetween` in `store/verify-asks.ts`, every recorded Verify ask in a range (AFK-11277), each with whether `code_health` was among the gates that refused it. Only asks of products that have adopted Code health count.
- **Past a limit at main and the hotspots**: `mainReadingsBetween`, every repo's settled readings of main in a range (AFK-11278). A week's figure sums each repo's last reading in the week (`metrics-code-health-main.ts`). From the `hub` delivery that carried AFK-13691's change at 00:23 UTC on 11 Dec 2026, `mainReadingsStandingAt` also reads each repo's newest settled reading started before the six weeks' first Monday, one seek a repo by its index, and a week's figure sums each repo's newest settled reading started before the week's end, wherever it started: the daily sweep reads a main again only once it has moved, so an unmoved main counts with its standing reading. A product is then named unread only where none of its repos has a settled reading, or each one's newest failed. Its hotspots rank every repo's five together by findings times landings, the repo's name leading each path where a product has several.
- **When each record began**: `codeHealthBegan`, each product's first counted landing, first recorded ask and first settled reading, a seek a repo or a product. A week that ended before one reads *Not recorded before d MMM.*, and the week it began in says *From d MMM*.

## Target and adoption

From that delivery, `src/lib/code-health/policies.ts` decides both, read through `codeHealthPolicyReadings` in `store/docs.ts`, which parses each product's Verification standard and Quality register only where its text moved since its last parse:

- `adoptsCodeHealth` decides whether a Verification standard has adopted Code health (a *Code health* section naming its starter version). The refusal before a Verify round (`codeHealthAdopted` in `verify.ts`) asks it too. A product that hasn't adopted reads a dash for refused, never 0.
- `codeHealthTarget` reads the percentage that opens the Target of the Code health row in the register (afk's Q15, 98%). Only an accepted register's counts. At a client and at All, By product gives each product its own target, and the track draws no mark.

## Words

From that delivery, `src/lib/code-health/share-words.ts` words every share the section shows: to a tenth, never rounded onto its target from either side, 100% only where no function missed. The tiles' words are `metrics-code-health-words.ts`'s and the lists' `metrics-code-health-list-words.ts`'s; the page is `MetricsCodeHealth.tsx` and `MetricsCodeHealthLists.tsx`, drawing with `MetricsTile.tsx`.

## Layout

From the `hub` delivery that carried AFK-11510's change at 08:12 UTC on 30 Nov 2026, *Hotspots at main* and *By product* draw stacked rows below `lg`, and from `lg` their desk tables only where their own panel, a container (`@container/hotspots`, `@container/products`), holds every track at its floor. The floors are constants in `MetricsCodeHealthLists.tsx`, beside the tracks they bound: `HOTSPOT_FLOORS`, the rank 1.25rem, the path 10rem, *Past a limit* 8rem and the landings 7rem, so the table shows from 456px of the panel's content; and `PRODUCT_FLOORS`, the product's name 10rem beside five fixed figures, from 636px. The path takes two shares of spare width to *Past a limit*'s one (`minmax(10rem,2fr)` beside `minmax(8rem,1fr)`), so neither grows before the other. Stacked, a product's name and its client wrap whole; only the desk table cuts a name. The row puts *By week*'s 26rem beside the list only where Metrics' column holds it, the 16px gap and the list's table, with the padding and border of the panel round it: 922px beside the hotspots (`HOTSPOTS_SPLIT`) and 1102px beside the products (`BY_PRODUCT_SPLIT`, in `MetricsCodeHealth.tsx`). A test in `MetricsCodeHealthLists.test.tsx` reads every width back from the floors.

## Kept

From that delivery, `keptBefore` in `metrics-kept.ts` splits the three range reads at today's midnight as it splits Metrics' others: the finished part is read once and kept, and a look reads only today's. When each record began, and the policies, are read on each look. From the `hub` delivery that carried AFK-13691's change at 00:23 UTC on 11 Dec 2026, the readings standing at the six weeks' start are a fourth kept read, all before today, so kept whole under a key naming that Monday and never read on a look the fill has warmed. The fill (`metrics-fill.ts`) reads them behind each start and each day's turn, through `readMetrics`.

## The tier's seed

From that delivery, `seed-tier.mts` seeds the records through `src/lib/hub-seed-code-health.ts` over six weeks: Acme Storefront, which has adopted Code health with a 98% target; Globex Billing, which hasn't, with a week nothing landed in; Globex Portal, whose main moved and wasn't read this week; the afk stand-in's two repos at main; and the real board's week (`WEEK_OF_CODE_HEALTH` in `real-board.ts`) on the stand-in's neighbour. Each repo's newest reading but Globex Portal's is an hour old, so the daily sweep reads none of them again while a copy lives. Globex Portal's read readings stop nine days back and, at a commit carrying AFK-13691's change, its newest reading, two days back, failed (`failedDaysAgo`), so it still reads unread under the standing rule.
