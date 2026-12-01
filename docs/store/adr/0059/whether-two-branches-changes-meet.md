<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Whether two branches' changes meet" (62ea2059-c216-476a-b04f-33feeffc7db5); change it there. -->

# Whether two branches' changes meet

## Whether two changes meet

`land` splits the other branches in flight that share files with a landing by whether the two changes meet (AFK-2565, `sharesWith` in `src/lib/lander.ts`). Whether they meet has one decider, merge-tree, as a conflict has (`tryRebase`).

- Each branch is merged onto main in a throwaway object store that borrows the bare's objects, and the two results are merged with main as their base.
- A shared file **meets** where that merge conflicts, or where the two changes come within 3 lines of each other in main's line numbers (`MEET_WITHIN`, read from `git diff -U0` of each against main). An insertion counts as the point between two lines, so changed lines 4 or more apart are apart.
- A file changed with no text hunk (a binary, a mode alone) meets whatever else changes it. So does every file a branch shares where it can't merge onto main by itself, and every share where the bare can't be tried at all.
- A path a check's `hands_back:` owns in main's `.afk/checks.yaml` is left out altogether, by `ownedBy` (`hand-back.ts`), the matcher the lander judges a hand-back by, since the lander writes it from main (AFK-2564). Only a check with no `paths:` counts, as `copies` is: one with `paths:` may not run on a landing, and then a hand edit lands as written.
- Each branch's tree on main is one merge of its tip, not a replay of its commits: hunk positions need only the tip.

`overlaps` lists only the branches with a file that meets, each with those files, and `next` names only those (`unmessagedLine`). `shares` lists the far files of every branch, a meeting branch's included, in an entry of its own, for information: nothing is owed for them. The landing record keeps both (`request.overlaps`, `request.shares`), so landing-speed's overlap pairs count only changes that meet.

The push hook (`POST_RECEIVE_HOOK` in `src/lib/git-remote.ts`) still names every shared file, and says `land` decides whether a message is owed.

Before AFK-2565 any shared file named an overlap. Of the 137 pairs from 23 to 25 Oct 2026 that could be measured from landed commits, 98 had every shared file's changes 4 or more lines apart, and each of the 23 that later conflicted was within 1 line.
