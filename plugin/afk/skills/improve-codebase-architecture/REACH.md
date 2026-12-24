# Change reach and test shape

The fourth look of *Where is change expensive*. A change is dear when it
reaches far: through imports into modules it never meant to touch, and into
tests that have to run again because they load it. This look reads how far,
and whether the slowest tests could move down to a seam that has stopped
changing.

Take it on every pass, attended or on the schedule, whatever the commits
did: its figures are only worth anything beside the last pass's. Each figure
goes in the record's *Where change is expensive* part, per repo, beside the
last pass's figure and the target in the Quality register's *Change reach*
row, or "no target" where the register has none. Where a figure can't be
read, say why in its place; never leave it out.

## The four measures

- **The largest cyclic group**: the most modules that each reach every
  other through imports, as a share of all modules.
- **Propagation cost**: the average share of all modules a change to one
  module reaches through imports.
- **Suite reach**: the share of the suite's time, in test files that reach a
  changed module through imports, for the median landing since the last
  pass, read twice: over every landing, and over only the landings that
  change a module the graph counts (on afk, under `src/` and not a test).
  The second is the one compared between passes. A product's landings fall
  into those that reach most of the suite and those that change only
  scripts, deploy files or tests and reach almost none of it, so the median
  over every landing follows how many of each a window happened to hold:
  afk's moved from 48% to 1.8% between two passes when half a window's
  landings touched nothing under `src/` (AFK-7850). Record both medians,
  each with its 9-in-10 figure and the shares of its landings over half the
  suite and under a twentieth of it.
- **Loading**: the share of the suite's time spent loading modules.

The first three count imports that run, at load or lazily (an `import()`),
never those the build erases, such as `import type`: that is the reading
the register's targets are set against. Give the load-time figures beside
them, and name the reading in the record. Beside the four, name the
product's own dependency check, where it has one, and how many entries its
list of known breaches holds, or "none".

**Reading them.** `reach.mjs`, in this skill's own directory (the base
directory the skill was launched with), works out the first three. It needs
only node, so it runs in a pass's own pod with nothing installed. Run it
from the root of your clone of each repo:

1. **The graph.** For JavaScript or TypeScript, `--scan` names the
   directories to read, those holding the tests among them, so the tests
   are importers: it reads each import's kind from its syntax and resolves
   the root tsconfig's `paths`. For another stack, give `--graph` a JSON
   file of each module and what it imports, kinds apart
   (`{ "a.py": { "load": [...], "lazy": [...], "type": [...] } }`), made
   with the product's own dependency check where it prints one, or else the
   stack's standard tool; a flat list per module counts every import alike,
   and the record says so. `--strip` takes a prefix off paths that don't
   match git's.
2. **The times.** Where you are served `read_landing_speed`, call it with
   `files` naming the checks that run the product's tests, and write the
   first window's `allFiles` to a file for `--tests`. Where none timed a
   file, suite reach can't be read: say so.
3. **The landings**: `--git . --since <commit>`, the commit your briefing's
   *Codebase pass: last at commit* line gives, or four weeks back
   (`git rev-list -1 --before="4 weeks ago" HEAD`) where it says *never
   run*. A run of commits from one session is one landing.

```
node <skill dir>/reach.mjs --scan src,test --tests times.json --git . --since <commit>
```

Its `suiteReach` gives the figures over every landing, and its
`suiteReach.modules` the same over the landings that change a module; where
`modules.landings` is 0, no landing changed one, so say so in the place of
the figure compared.

Loading is the same tool's `loading` for each test check, where the runner
prints how long it spent loading; where it reads null, write "not reported
by its runner".

## Test shape

- **The suite's shape**, from the same tool: each test check's cost a test,
  `tests.summed.msPerTest` (its files' summed time over its tests), against
  the windows before: holding or falling as the suite grows means a pyramid,
  rising means its new tests cost more than its old. Give the wall figure,
  `tests.msPerTest`, beside it: it falls whenever the check gains workers or
  shards, so a fall in the wall figure alone is capacity, never a pyramid.
  Where `summed` is null, say its files weren't timed; where `summed.timed`
  differs between two windows, say so rather than compare them. Then its
  `slowestTenth`, and each repo's `changed.testShare` (rising means tests
  tied to the code's internals).
- **The files list**: the list of files not yet meeting Test shape, which
  the *Test shape* section of the product's Verification standard links.
  Give how many rows it holds and their summed minutes per landing beside the
  last pass's: both should fall. "No list yet" where there is none.
- **The seam behind each slow file.** For each of a test check's
  `slowestFiles`, find the edge its tests pay to reach, by what they import,
  among the edges the product's Architecture marks: its tables' *Edge*
  column gives each edge's kind, the seam in front of it and where its own
  tests run. Take the seam only from there, never a guess of your own:
  where the Architecture marks no edges, say so, and that no seam can be
  read. Then read the history of the seam's files over the last four weeks
  (`git log --since="4 weeks ago" -p -- <seam files>`): how many commits
  changed them, and whether any changed the interface, the reads and writes
  the seam offers, rather than only what sits behind it. Record each file
  with its median time, its edge, its seam, and those two counts, or "no
  edge" where its tests reach none.

## Candidates from this look

- **Push these tests down.** A slow file behind a seam whose interface has
  not changed for four weeks: the tests of its logic move to a stand-in for
  the seam, and the edge keeps one test of its own, covering what the
  stand-in assumes. Give the file, its time, the seam and the four weeks'
  history, and what the edge's own test must still prove.
- **Where the seam still moves**, push nothing down. Make the file's
  fixtures cheaper, such as a prepared state restored per test, where that
  cost is plain; otherwise only record it.
- **A measure off its target** with a fix in view is a candidate too, such
  as a cycle cut by moving the shared code down, or entry points that load
  a whole module where they need one part of it. Off target with no fix in
  view, say so in the record.

No candidate cuts a gate to save time.
