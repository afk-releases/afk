# Where is change expensive?

Step 1's last question, in full. Code can read well and still be slow to
change: a clone that takes an hour to become runnable, a check that takes
longer every week, a file too long to read in one go. No single commit is
slow, so only a pass that looks for it finds it.

Every pass the paragraph at the end sends to a look takes it, however small
the product: a small repo's look is quick, and its figures are what the next
pass compares against. Never judge a look not worth taking. The review
record always has a part headed *Where change is expensive*, giving, per
repo:
- the clone's total time, each step's time, and each step that failed or
  that the documents got wrong or left out. Where no document covers how to
  make the checkout runnable, that is the first finding. Woken with the
  demo and sent to no clone, say so instead;
- the landing figures and open flags, with the files most often in
  conflicts, or that there are none yet;
- the largest tracked files with their lines, saying whether any is over
  2,000, and the files that crossed since the last pass, or none;
- the four Change reach measures and test shape's figures, with the seam
  behind each of the slowest test files, as [REACH.md](./REACH.md) says.
- the code at main past a Code health limit, the share of last week's
  landed functions that kept to the limits, and the hotspots to split, as
  [CODE-HEALTH.md](./CODE-HEALTH.md) says.

**A fresh clone.** For each repo, make a fresh clone into `$AFK_SCRATCH`
from the remote your briefing names for it, and make it runnable using only
the product's own documents, the ones on making that repo's
checkout runnable, as a Do would. Time each step (`date +%s` either side)
up to the documents' own proof that a clone is runnable: a typecheck, a
build, one named test. Never run the whole suite for it. Note each step
that failed, and each the documents got wrong or left out. Where the
documents give no proof, that is a finding too: stop at the install and say
so. Correct the documents with `edit_doc`, as step 3 says for anything
true of the codebase. A step only code can fix, such as a slow install or
a setup that needs a service the documents can't conjure, is a candidate.
Put the clone's total time in the record, with each step's time and what
was wrong. The next pass compares against it. Delete the clone when you
are done.

**Slow landings and tests.** Where you are served `read_landing_speed`, as
a codebase pass is, it gives this product's
landing figures over the windows you pass it, defaulting to this week, the
week before and four weeks earlier. Per repo, it gives land to landed and
the queue. Per check, it gives the median passing run and the share of
runs lost to the line. It also gives the product's open landing-speed
flags, which are the measures over their basis on *Worth a look*, and the
test files' times where it has them. Read the slowest first, then the
fastest-growing. A check that rose, a test file that dominates a check,
and a share of runs lost all point at code. A flag showing the lander's
place slowed is the platform's to fix, not this product's: note it, and
file nothing for it. Per repo it also lists the files most often in landing
conflicts and most often shared by overlapping branches: conflicts on a
file are evidence for a split, while overlaps alone only show that
branches touched it, not a split candidate.

**Long files.** For each repo, list the tracked files over 2,000 lines,
largest first (`git ls-files` and `wc -l`). 2,000 lines is the length a
session reads in one go. Then find the files that crossed that line since
the last pass, using the lander's own rule. A file crossed where it has
more than 2,000 lines at HEAD and had 2,000 or fewer at the repo's
last-pass commit (your briefing's *Codebase pass: last at commit*), or
didn't exist there; *never run* makes every one of them new. Skip what the lander skips:
lockfiles, snapshots and goldens, binaries, and files the repo's
`.gitattributes` marks `linguist-generated` or `-diff`. A split along a
seam is a deepening candidate like any other. Where a file is long but has
no seam to split on, decline it in the record with why.

**Woken on the schedule**, look only at what the commits you walk did: the
files they took past 2,000 lines, and the open landing-speed flags. Make a
clone only where those commits touch a manifest, a lockfile,
`.afk/checks.yaml`, or where the documents on making a checkout runnable
changed since the last pass, and take the [Change reach](./REACH.md) and
[Code health](./CODE-HEALTH.md) looks whole. **Attended**, do all five over
the whole product.
