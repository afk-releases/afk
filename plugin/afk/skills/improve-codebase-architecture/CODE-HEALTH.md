# Code health

The fifth look of *Where is change expensive*. A function past a Code
health limit is dear to change: too long, too nested or too branched to
read in one go, and every landing that touches it pays again. This look
reads how much of the code is past a limit, how much of what landed last
week kept to the limits, and which files to split first.

Where you are served `read_code_health`, take it on every pass, attended
or on the schedule, whatever the commits did: its figures are only worth
anything beside the last pass's. Where you are not, say so in the record,
and take nothing else from this look. Each figure goes in the record's
*Where change is expensive* part, beside the last pass's figure, or "first
reading" where no pass before yours gave one. Where a figure can't be read,
say why in its place; never leave it out.

## The reading

For each repo, call it with the repo and no `branch`: it
reads the repo at main whole, in a pod of its own, and can take a few
minutes. Its answer opens with three parts:

- **The head**: the files and functions read, and how many functions and
  files are past a limit.
- **The landed line**: of the new or changed functions landed last week,
  Monday to Monday, across the product's repos, the share with no Code
  health smell, an explained one counted as a miss, beside the target the
  accepted Quality register's *Code health* row gives. It is the same in
  every repo's answer, so record it once for the product.
- **The hotspots**: how many files with a finding changed in the last 28
  days, which is the number of rows the *Code health files list* holds, and
  the first ten of them ranked by findings times landings, a landing being
  one landed change however many commits it had.

Then the finding lines follow, a file at a time.

## What the record gives

Per repo, beside the last pass's figures:

- functions and files past a limit at main;
- the files with a finding that changed in the 28 days, and the rows the
  *Code health files list* holds, which the *Code health* section of the
  product's Verification standard links. Where the two differ, name the
  files that are in one and not the other. "No list yet" where there is none;
- the hotspots, each with its score and where it is homed.

Once for the product: the landed share, against the *Code health* row's
target in the Quality register, or "no target" where the register has no
such row or none a person accepted. Where the register has no *Code
health* row, say so in the record: the tech lead proposes it.

## Candidates from this look

A hotspot is **homed** where an open todo will split it: its row in the
files list names one, or `search_todos` for its path finds one. Read the
todo to be sure it splits that file. Each hotspot not homed is a candidate:
split the file's functions that are past a limit. Where the product's
Verification standard has no *Code health* section, record the hotspots
and file nothing: until the section is adopted, no Verify holds a split to
the limits.

A split's body says, at filing:

1. **Which functions.** The functions past a limit that the most landings
   touched, counted over each function's own lines at the commit named
   (`git log -L <first>,<last>:<file>`). Never `git log -L :<name>:<file>`,
   which takes a function nested in another for the outer one. A tie at the
   last place is taken whole, and a tied function already clean needs
   nothing.
2. **Arguments.** Each function lands within the arguments limit
   (the reading's own description lists the limits), through an options
   object or grouped parameters, counting what the change leaves.
3. **Tests.** Every assertion and fixture stays. A test changes only how it
   calls a function whose signature changed, in a commit of its own whose
   body says how it was rewritten, and the closing names those files. A
   branch the split moves that no test reaches gets a case through its
   function first, passing at main.
4. **The reading.** A Do is not served the reading at main. Its Verify ask reads
   its change, and is refused while a smell no commit body explains
   remains; the lander's `code-health` run reads its landing. The split
   asks for both, and leaves the reading at main to whoever keeps the files
   list.
5. **Where the parts go.** Where the file is past 2,000 lines, or the
   parts would take it past, the split names where they go: into the
   module the file's own split todo makes, or in place, with the reason.

Give the file, its findings, its landings and its score with it. Where a
hotspot's shape is inherent, such as a table, a parser's dispatch with one
branch per token, or generated code, decline it in the record with why.
