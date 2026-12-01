<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The product boundary" (be453d00-3d7f-4b99-95ed-878cdd956e0d); change it there. -->

# The product boundary

## The product boundary

The line between afk and every product it serves. afk's goals carry it as a constraint: "A product never needs afk to build, run or test itself; afk adds to it only from outside." Every Do and every Verify, on every product, is briefed with its first four points (`PRODUCT_BOUNDARY_RULE` in `src/lib/preambles.ts`, AFK-1855; [The briefing: where the doctrine lives](the-briefing-where-the-doctrine-lives.md)), so a Verify sends back a change that crosses it.

- **A product never needs afk to build, run or test itself.** Delete afk and the product still builds, runs and passes its own tests, by its own commands.
- **afk adds only from outside,** through two doors: the `.afk/` declarations in the product's repo (`checks.yaml`, `environment.yaml`, `journeys.yaml`, and `load.yaml`, the product's own load command a soak runs against its staging place, read from its `afk-soak:` output lines, AFK-5515), and the standard output of the product's own tools, such as a Playwright JSON report, JUnit XML, a trace or an Xcode result bundle.
- **afk's kit is preloaded, never imported.** It enters a run from outside (`NODE_OPTIONS=--require`, a relay on a leased simulator), so the product's tests import nothing of afk's and carry no afk refs. `.afk/journeys.yaml` is where a journey's ref meets its test.
- **A dev script may notice afk if it still works without it.** It may add something where afk is there, never need it.

## How to tell the cases apart

Ask what happens without afk. Where the product still builds, runs and tests, and only afk's extras go, the change is on the right side. Where something fails, waits or reads a path that isn't there, it crosses. The same holds from afk's side: where afk can only do its job by changing the product's code, the job belongs in a declaration or in the output of the product's own tools.

On the right side:
- `.afk/checks.yaml` runs the product's own `npm test`, and names the report it writes.
- `.afk/journeys.yaml` maps a journey's ref to a test by file and name, and the test names no ref.
- A test names its steps with `test.step` or an XCTContext activity, and afk reads them from the report.
- afk's cursor, pacing and recorders reach a stock `npx playwright test` through a preload.
- A dev script that finds `AFK_URL` set also prints a link to the session, and does the same work without it.

Across the line:
- A product's script reads afk's kit from `~/.afk/releases`, or calls a function afk's kit puts on the page.
- A product's script calls afk's API with a session's token, to lease a Mac or a simulator, say.
- A test imports a helper from afk, or carries an afk ref.
- A build or a test fails without an afk variable or path.
- afk changes a product's files to make a run work, where a declaration in `.afk/` would say it.

## On afk itself

afk is a product on its own board too, and there afk's code is the product: where it reads afk's home, holds a session's token or calls afk's API, afk is doing its own job, and nothing crosses. The line there runs between afk's repos and a running afk: they build, run and test by their own commands, with no board, session or cell.
