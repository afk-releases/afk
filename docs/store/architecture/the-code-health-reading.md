<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The code-health reading" (0b0be7af-a50d-45a6-a61e-e2b78fe5314f); change it there. -->

# The code-health reading

afk measures the code health of a change, or of a repo at main, from outside the product and in any language lizard reads (AFK-10364, part R2 of the code-health plan). The reading measures, and `src/lib/code-health-limits.ts` decides the limits ([The deciders](the-deciders.md)). The reading never refuses anything itself; from the `hub` delivery that carried AFK-10366's change at 22:24 UTC on 26 Nov 2026, a Verify ask whose reading finds what no commit message explains is refused where the product's Verification standard has a Code health section (ADR 0095's ask). `read_code_health` serves it to roles, and from the `hub` delivery that carried AFK-10365's change at 14:44 UTC on 26 Nov 2026 the lander records it on every landing as its own check `code-health`, and a Verify ask reads it over the branch.

## Where it runs

The hub builds the reading's tree, and the product's check place runs it in a pod of its own: `placeFor(product).readReport`, a read run outside `check_runs` and every landing's queue where `read_code_health` asks it. From that delivery the lander's reading and a Verify ask's are each recorded as a `code-health` run, the lander's inside the landing's own checks. It never runs in the hub's process, and never in the secrets scan's pod, tree or container.

- **The pod.** It runs `python:3.13.18-slim` by digest (`CODE_HEALTH_IMAGE` in `reading.ts`), pulled through the cell Zot's docker.io mirror. It has no setup. It runs on the cell's own pool (`cellPool`), as the secrets scan's pod does, in the lander's class.
- **Network.** It gets a check pod's network and secrets, which means none of the client's secrets. The reading fetches nothing and opens no socket.
- **The command** (`readingCommand`) is `cd /tmp && exec python3 -I /work/tool/code_health.py /work/read.list /work/code-health.csv`, plus `--duplicates --digests` on a change. From the `hub` delivery that carried AFK-11278's change at 02:30 UTC on 28 Nov 2026, the command for a whole reading runs the script without `exec` and then says the memory peak of the pod on `[afk] memory peak:` (`SAY_PEAK`), keeping the script's exit, and the whole `Reading` carries it as `peakBytes`; a change's command and output stay as they were. `-I` imports nothing from the current directory, the script's directory or the environment. The script reads every file of the branch as text and runs none of it.
- **Its size** (`READING_POD`) was measured in a Do pod on x86 with 2 CPUs:
  - a change gets 512 MiB and 2 minutes, from the largest of afk's last 60 landings: 71 files at both sides, 7.3 s and a 287 MiB peak;
  - a whole repo gets 512 MiB and 5 minutes, from afk at main: 4,612 files and a 60 MB tree, 49 s and a 188 MiB peak.
- **Its exits** (`READING_EXITS`) are the script's alone. lizard 1.26.1's own exit (2) lives only in `lizard.py` and its command line, as its source shows, and the script imports neither, so a reading never ends on it:
  - 4: lizard's modules wouldn't import from the wheels.
  - 3: afk's script couldn't read its list or write its report.
  - 1: Python's own exit, on an error nothing caught.
- **A reading that ends without a report** (killed, timed out, never given room, or garbled) comes back as `{ failed }`, in words (`readingStopped`). It is never thrown and never read as clean. It touches no other check's outcome.

## The tree (`tree.ts`)

`readingTree` writes one git tree of blobs in the clone it reads from, through a scratch index, and offers it to the cell. Nothing of the branch is written to the hub's disk, and a link or a submodule never reaches the pod. The tree holds:

- `head/<path>`: each file read at the head.
- `base/<path>`: each file at the merge base, under its old path where git reports a rename (`diff -M`). A file the change deletes appears at the base alone, so that a function moved out of it pairs with where it went.
- `tool/`: `code_health.py` and the vendored wheels, taken from this install's own tree (`TOOL_FILES`) and never from the branch.
- `read.list`: NUL-separated pairs of side and path, which the script reads.

These are left out without a word:

- lockfiles (`isLockfile`);
- links and binaries;
- what the head's `.gitattributes` marks `linguist-generated`, `linguist-vendored` or `-diff`;
- files whose extension says they hold no code: documents, data, configuration, styles, images and templates (`NOT_CODE`), and files with no extension at all.

A file past 1 MiB is listed as not read. A whole-repo reading passes no base, so every file is read at the head alone.

From the `hub` delivery that carried AFK-14785's change at 09:27 UTC on 23 Dec 2026, the scratch index holds the reading's entries under `r/`, taken as its tree with `write-tree --prefix=r/`, and beside them each file read at both sides as a pair of blobs, `a/p<i>` and `b/p<i>` (`writeTrees`). One `git diff -U0` of the whole tree's `a` against its `b` gives every pair's hunks, so a reading starts the same number of git processes however many files change. The diff passes `--no-color`, `--no-ext-diff`, `--no-textconv`, `--text` and its own prefixes, so a repo's config or attributes matching the scratch names change no hunk, and a pair whose blobs are alike, as a pure rename's are, gets none. Every pair's diff is one child's output, held to `CHILD_OUTPUT_BYTES`; a change past it fails the reading.

## The script (`code_health.py`)

lizard 1.26.1 runs as a library from its wheel, through zipimport. The script picks a reader by a file's extension alone, and reads `.mts` and `.cts` as TypeScript. A file no reader reads is listed `unread`.

The script uses lizard's comment counter, less what a comment tells it: a branch's `#lizard forgive` doesn't drop a function, and a comment saying GENERATED CODE doesn't end a file.

**The figures.** Several come from lizard as it gives them:

- lines of code;
- cyclomatic complexity, less the branch lizard's JavaScript and TypeScript readers add for each parameter's default value, which is noted where they add it;
- arguments, less a Python method's `self` or `cls`;
- a constructor mark, by name.

Cognitive complexity comes from one of lizard's `-Ecognitive` counters. afk's own measures come from that same counter's open structures:

- **nesting**: the control structures open where one opens;
- **bumps**: top-level chunks (an if with its else ifs and else, a loop, a switch, a catch) in which a structure opens two or more deep;
- **operators in a condition**: the most logical operators in one head of an if, an else if or a loop.

Returns and runs of asserts in a test file are counted by the script. In a language whose blocks lizard doesn't track (Ruby, Lua, Erlang and the like), nesting, bumps and operators are left empty, and are never read as nought.

**Where lizard misreads a token.** A `Feed` gives lizard's brace counter what the token really is. afk's replay of its last 50 landings found each of these:

- a template literal's `${ }` is a pair of brackets, never a block;
- a keyword after `.` or `?.` is a property, as in `.catch(`;
- the brackets and `;` that a nested arrow's tokens took belong to the function around it too;
- a `,` ends a ternary opened at its own depth;
- each head's count of operators belongs to that head's own frame.

So cognitive complexity can read lower than lizard's own `-Ecognitive` does.

**Template literals.** lizard 1.26.1's JavaScript and TypeScript readers hand a `${ }` expression on as one token, and their state machine skips a template to its closing backtick. In those languages the script splits the expression into its own tokens before lizard reads them, and has lizard's state machine read each `${ }` as a bracketed group. An arrow written inside one is then a function of its own, as it is outside a template, and every ternary and `&&` in the expression counts (AFK-10593). A reading takes the script from the installed release's tree, never the branch's (`TOOL_FILES` in `tree.ts`), so Dev Squad's hub has read templates this way only since the `hub` delivery that carried AFK-10593 at 14:44 UTC on 26 Nov 2026.

**JSX in a TSX file.** From the `hub` delivery that carried the fix of AFK-11802's done-when 5 at 20:00 UTC on 30 Nov 2026, the script corrects three misreads of lizard 1.26.1's TSX tokenizer, each of which let a function run past its closing brace, often to the file's end, swallowing the functions after it: at afk main 6b5c8acd, 95 functions in 12 TSX files went unnamed, among them every function after `CellRow` in `CellsCard.tsx`. They act on the tokens before lizard's reader and any counter see them, so `Feed` is left as it was.

- **A quote in an element's text**, such as the apostrophe in *The gateway's last apply failed*, a `"` or a backtick, opened a string that ran to the next quote. A quote the tokenizer is handed in an element's text stops the reading (`watching_tsx_tokens`); `texts_quoted` then has the tokenizer alone read the source once, dropping at each such quote the string the pattern read and reading on from the quote as a ’ (`read_from`, lizard's `template_tokens` resumed mid-source), then makes each of those places a ’, which keeps every line's number, and reads the mended file whole. So a file is tokenized three times at most, however many quotes its text holds: a reading of afk's 566 TSX files takes about 7.5 to 8 s of CPU against 6.6 s before, and a generated 1.6 MB page with 36,000 apostrophes in its text 4.2 s against 1.6 s.
- **A comment between `(` and an element** left the element read as code. The tokenizer reads past a comment to the token before it (`reading_past_comments`).
- **A closing tag of a dotted name holding a `_`** (`</CONTEXT_PARTS.Item>`) was read as `<`, `/` and the rest, so the element never closed. It is read as one token.

JSX inside a template's `${ }` with a quote in its text is still misread, as lizard's template scanner reads the whole template first; afk's code holds none.

**Duplicates.** With `--duplicates`, lizard's duplicate finder runs over each side. Each group keeps only the blocks of its most common shape: names are set aside and constants are kept, so two rows of a table repeat nothing. A block of imports and brackets alone is dropped.

**The report.** The script writes one CSV with every field quoted by Python's csv module. Its rows are `file`, `function`, `unread`, `error` and `duplicate`, and an `end` row counts the rows before it.

**Digests.** With `--digests`, each `function` row ends with the digests of the function's own lines, space-separated (AFK-10594). A line belongs to the innermost function around it, as lizard's figures leave a nested function's lines to that function, and the line a nested function starts on counts for the function around it too. Each line is read with its whitespace taken out. A line ending in a comma or an open bracket is read with the next, so a wrapped signature reads as it was, and a comma before a closing bracket is set aside. Blank and bracket-only lines are left out. A whole repo's reading passes no `--digests`, and its rows end empty. Dev Squad's hub reads with the code and the script of its installed release (`TOOL_FILES`), so it has passed `--digests`, and paired by lines (below), only since the `hub` delivery that carried AFK-10594 at 14:44 UTC on 26 Nov 2026.

## Findings (`report.ts`, `findings.ts`)

`readReport` reads the CSV strictly (RFC 4180). A whole repo's report runs to millions of characters, so the hub reads it a slice at a time, letting its thread go every `READ_CHARS` characters and every `READ_ROWS` rows, and `findingsOf` every `JUDGE_FILES` files (Verification standard 2.20). A row of the wrong kind or width, a number that isn't one, a quote out of place, or a missing or miscounted `end` row makes the report garbled. A file name holding a newline therefore stays one field and forges no row.

`findingsOf` pairs each head function with a base function in three steps:

1. where the diff (the `git diff -U0` hunks the tree builder kept) left the function's first line alone, it pairs with the base function of the same name on that line;
2. where the change wrote that first line, it pairs with the one base function of its name inside that hunk;
3. a named function pairs with the nth function of its name; an anonymous function pairs by place alone.

A function that pairs with none of these, and whose name exactly one unpaired base function in another changed file has, counts as moved there.

A function still unpaired pairs by its lines (`pairMoved`, AFK-10594). Its partner is the base function, in any changed file and paired or not, that holds at least two thirds of its own lines (`MOVED_SHARE`), counted by digest. Among several, the one holding the most wins, then the one nearest its size. So a renamed function, or a body split out of a function still there, reads before → after against where it came from, and one base function can be the partner of several, as a split makes several. A line held by more than `COMMON_LINE` (32) base functions, such as `return null;`, still counts towards a share but finds no partner by itself. The pass lets the thread go every `MOVED_ROWS` functions. A function with no such partner reads new. A copy left in place shows as a duplicated block where it is long enough.

**On a change**, a figure is a finding where it is past its limit and either the function is new or the figure was lower at the base. The same holds for a file's average complexity and its large assertion blocks. A new file's lines and file complexity are held only in a new file. A duplicated block is the change's where the head holds more blocks of its shape than the base did.

**New or changed.** From the `hub` delivery that carried AFK-11276's change at 00:14 UTC on 28 Nov 2026, a change's reading also counts, in `read`, the head functions new or changed, the count Q15's share is over (`tally` in `findings.ts`, by the tech lead's definition in AFK-11262): a function with no pair is new; one with a finding is changed; and so is one a hunk writes a line of, or deletes lines inside, unless it holds exactly the lines of the function it paired with, by digest, since a move rewrites every line it moves. A function in a file the change adds counts as written throughout, and a file not read counts nothing. Among them, it counts those with a figure already past its limit that the change left no worse, and no finding: old code rule 7.2 forgives. A whole repo's reading counts neither.

**On a whole repo**, a finding is every figure past its limit. Nothing is held only in a new file there, and duplicates aren't read.

**The words** are the plan's table: `` `path:line` `name`: new, complexity 14 (limit 8), 96 lines (limit 69) ``, `before → after`, *an anonymous function*, `` `path`: average complexity 3.1 → 4.6 (limit 3.9) ``, `` `a:10-30` repeats `b:44-64`, 21 lines ``, `` `path`: changed, and not read (…) ``. A clean change reads `nothing found: no function taken past a Code health limit`. A change with any file not read never reads clean.

## `read_code_health`

`read_code_health` (`tools/code-health.ts`) is served to the tech lead with its role on, the codebase pass (job `architecture`) and explorations (`harness-mcp.ts`, grant `code-health`). It is never served to a Do or a Verify.

It reads one repo of the session's own product, either at main whole or as a branch on afk's remote against its merge base with main. It reads in a `--shared` clone of the product's bare repo (`repo.ts`), which goes once the reading ends. A clone left behind by a server that ended is removed after 6 hours. A reading waits up to 5 minutes for room in its cell.

The answer has a head, which counts the files and functions read and those past a limit and says that duplicates are read only on a change. Then come the finding's lines, one file at a time, the files with the most findings first on a whole read. The lines are capped at `most` (300 unless named), with `and N more` last, and `path` narrows them to one directory.

From the `hub` delivery that carried AFK-10371's change at 07:31 UTC on 9 Dec 2026, a reading of main whole adds two parts between the head and the lines, for the codebase pass's Code health look (`plugin/afk/skills/improve-codebase-architecture/CODE-HEALTH.md`). The first is the landed line: the share of new or changed functions landed in the last whole week, Monday to Monday in the board's zone as Metrics bounds it (`lastWeek` in `answer.ts`), summed by `landedWeek` over the product's own rows of `codeHealthLandedBetween`, across its repos, and worded by `shareWords` beside the target `codeHealthFactsOf` reads from an accepted register. The second is the hotspots: the files with a finding that changed in the 28 days, then the first ten (`ANSWER_HOTSPOTS`) by `hotspotsOf` over `landingsByPath` on the repo's bare, the ranking the daily reading keeps, narrowed by `path`. A part that can't be read says why, and the reading stands. A branch's reading adds neither.

## The daily reading of main (`main-sweep.ts`, `hotspots.ts`)

From the `hub` delivery that carried AFK-11278's change at 02:30 UTC on 28 Nov 2026, the hub's leader reads each repo of every active product at main whole once a day, for Metrics' Code health section (the code-health plan's C3), as follows.

- **When.** A clock ticks every 10 minutes (`MAIN_SWEEP_MS`), first 10 minutes after the lead so each cell has reported. A repo is read where it has no reading yet, or where its main on the bare has moved since its last kept reading and that reading is a day old (`mainDue`).
- **The tick waits on no queue** (Verification standard 2.37). It marks each due repo's reading `running` in `code_health_readings`, starts `readMain` unawaited and returns; a later tick finds it settled. A repo whose reading is running isn't started again.
- **A stale mark.** A running mark older than `READING_BOUND_MS`, 20 minutes (the reading's 5 minutes waiting for room, the whole pod's 5, and 10 for the hub's part), is failed with why, as a restart or a lost lead leaves one.
- **Backoff** (2.35). A failed reading is kept with why, and its repo is tried again an hour after, the gap doubling with each failure in a row up to a day (`retryAfterMs`); a kept reading resets it. Each failure has a `code-health` line in the hub log.
- **The hotspots.** One `git log` over the 28 days before the reading runs on the repo's bare as a child process, streamed and read `LOG_LINES` lines at a time before the thread is let go. A file's landings are the distinct pairs of its commits' `Afk-Todo` and `Afk-Session` trailers, a commit with neither counting once. `hotspotsOf` ranks files by findings at main (functions past a limit and the file's own figures past a limit) times landings, and keeps five.
- **What a reading keeps:** product, repo, sha, its start and end; files read and not read; functions read; functions past a limit; files past a limit of their own; files with a finding that changed in the 28 days; the five hotspots as JSON; and the pod's peak. From the `hub` delivery that carried AFK-11279's change at 09:23 UTC on 28 Nov 2026, it also keeps how many files hold a finding at all (`files_with_findings`, null on a reading kept before), and each hotspot carries its own figures past a limit in the reading's words (`figures`, by `figureWords`). It is no check run, so no landing figure, Speed's checks or `checkReadingsOnMain` reads it.
- **Who reads it.** From the `hub` delivery that carried AFK-11279's change at 09:23 UTC on 28 Nov 2026, Metrics' Code health section reads these readings (`mainReadingsBetween`): a week's figure at main sums each repo's last reading in the week, and its hotspots are that reading's five, ranked again together across a product's repos ([Metrics' Code health section](metrics-code-health-section.md)).

## lizard's supply chain

The reading runs lizard 1.26.1 and pygments 2.21.0, the one package lizard imports at run time, as the wheels PyPI publishes. They are kept under `vendor/code-health/`. `wheels.test.ts` holds each wheel to:

- the SHA-256 that PyPI publishes for it (`VENDORED_WHEELS` in `wheels.ts`);
- an upload at least three days before it was added.

pathspec isn't vendored: lizard imports it only to read a `.gitignore` while walking a directory, and the reading walks none. `next.config.ts` traces the script and the wheels into the hub's image. The Security standard's *Supply chain* section lists lizard among the pinned scanners.
