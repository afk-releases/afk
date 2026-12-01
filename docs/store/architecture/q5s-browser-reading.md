<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Q5's browser reading" (f297cd10-9410-41bc-8f60-8c3266f83bf3); change it there. -->

# Q5's browser reading

Q5 (Errors) is read in production twice: as each route's 5xx by the route check, the server's own and, on a hub, those the front door gave people (AFK-4641; [Which routes got slower: route timings](diagnosing-a-slow-afk/which-routes-got-slower-route-timings.md)), and as pages breaking in people's browsers by this reading (AFK-2873, part P2 of the plan for epic AFK-2866). It reads what [the browser error record](the-browser-error-record.md) keeps.

## What a page break is

afk's two error pages catch a page breaking, and each reports what it caught:
- **`src/app/error.tsx`**, kind `page`: a page throws as it draws. The root layout stands, so the nav rail and status bar stay, and the page is drawn as the not-found page is: a page header titled *Error* whose back is the one way back, over *afk hit an error while showing this page. Reload to try again.* and Reload. It names no tab.
- **`src/app/global-error.tsx`**, kind `app`: the root layout throws. It brings its own document, fonts, `globals.css` and dark theme, and shows one card, *afk hit an error*, *Reload to try again.* and Reload, titled *afk*.

Their words are the UX standard's *A page that throws shows afk's error page, with Reload*. Neither shows the error's message or digest. Reload loads the page afresh, so its reads run again.

## What the reading judges

`browser-check.ts`, the *browser errors reading* clock, every 5 minutes on the leader:
- **An install's window is its whole life,** from its server's start (`routeInstalls`) to the next install's start, or now. `browser_errors` counts each fault for a build's whole life with no time per throw, so a trailing day can't be read, and would mix builds.
- **Breaks** are people's `page` and `app` throws of the install's build (`peoplePageBreaks`). **Views** are people's page views in its window (`pageViews` on `ui_usage`, which keeps no software's). A tab left open across an install keeps its build, so its breaks count against the install that built it while its views count in the window it was viewed in.
- **When it judges:** the running install once its window holds `MIN_VIEWS`, 300 views, about a day's on the board (179 to 559 a day from 25 Oct to 2 Nov 2026); and the install before it once the running one has started, whatever its views, so a short install that broke pages is still judged (AFK-2852's answer, 3 Nov 2026).
- **The target** is the accepted Quality register's `targets:` part `Q5 <n>% of an install's page views broken` (`parseBrowserTarget`, `readBrowserTarget`), and 0.1% (`BROWSER_TARGET`) where the register signs none. An install passes it with more breaks than the target's share of its views.

## What it keeps and who is told

- One `browser_flags` row per install past the target, with its breaks, views and target. It clears when the share falls back under the target, and when the install is no longer one of the two the reading reads. Cleared rows go after 30 days.
- `READINGS.browser` keys a finding by install (`hold: install`), as Verification standard rule 2.17 has it for Q5: a row that clears and comes back under the same install keeps its `since` and stamp, so Q5's owner, the ops manager, is told once per install (`BROWSER_WAKE_TASK`, `browserWords`). With the ops manager off, nobody is told and the row links to the product.
- Overview's *Worth a look* shows one row for every standing install, wherever product afk is in the scope, with counts only: *Pages broke in people's browsers more often than 0.10% of an install's page views: 3 of 410 page views under 1a2b3c4 (0.73%).*

## Reading it

`read_browser_errors`, served to the ops manager and tech lead of product afk alone, gives an install's counts by kind, route and kind of browser, its 20 most thrown groups with their samples, its reading, and every install standing past the target. A sample can carry what a page showed any client's people, so no role on another product is served it.
