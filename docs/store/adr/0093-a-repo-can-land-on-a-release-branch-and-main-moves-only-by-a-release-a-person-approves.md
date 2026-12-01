<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0093 A repo can land on a release branch, and main moves only by a release a person approves" (4b40d2e1-5912-4d46-b79d-01f81267b52d); change it there. -->

# 0093 A repo can land on a release branch, and main moves only by a release a person approves

**Status:** accepted, AFK-1060 (the first row of AFK-1033's afk's controls), 19 Oct 2026. It amends [ADR 0057](0057-the-git-of-record-is-reached-through-a-host-adapter-and-afks-github-app-is-the-only-pusher-to-main.md) for a repo that sets it, and leaves every other repo exactly as 0057 says.

## Context

afk lands every repo straight onto main ([ADR 0059](0059-landing-is-a-request-to-a-lander-per-repo-which-checks-mains-afk-checks-yaml-in-containers.md), AFK-742), and recommends that: people's gate is delivery to production. Some installations' git host rules require a person to review a change before it reaches main. In the user's words, 15 Oct 2026: "the default is main, it's only _not_ main when set that way."

## Decision

**A per-repo setting, `product_repos.release_branch`, off by default** (null). It names the line's own branch on the git of record (for example `afk/line`). It is set with `update_repo`'s `release_branch` or `PATCH /api/products/<id>/repos` (`releaseBranch`), and no screen shows it. `''` or null turns it off. A session's `update_repo` that sets, moves or clears it waits on the user's card first (a `release-branch` delivery card, AFK-1514), as `remote_url` does, since setting it puts main behind a review and clearing it lets deliveries take commits the record's main never reviewed.

**Turning it on is refused** (`releaseBranchRefusal` in `src/lib/releases.ts`):
- where the name isn't a branch name, or is one afk already uses (`main`, `master`, the repo's own main, `afk-release/…`, `s/…`, `landing/…`), rules a push branch shares (`lineBranchNameRefusal`, AFK-10294);
- where the repo has a push branch ([ADR 0057](0057-the-git-of-record-is-reached-through-a-host-adapter-and-afks-github-app-is-the-only-pusher-to-main.md)'s *A push branch*, AFK-10294), which keeps afk off main its own way, and a push branch is refused on a repo with a release branch;
- where the repo isn't on the lander, holds its push, or doesn't reach its git of record through afk's App (route `app-main`), since only then does afk own both branches;
- while the App's installation lacks **Pull requests (write)** (`releasePermission` in `git-of-record.ts`, read from the installation's `permissions`). afk's own App's manifest keeps Contents and Metadata (and Actions read); an installation that wants releases grants Pull requests (write) on its own App.

**With it set:**
- **The App pushes afk's main to the line's branch, never to main** (`pushMain`'s `to`). `land` is unchanged for sessions: it moves afk's main, and the line never waits on a release.
- **The stray-write guard reads the line's branch** (AFK-737's `recordDrift`, `guardedBranch` in `lander.ts`), since that is the branch only the App writes. `catch_up_main` catches up with it too. A release merged into the record's main, merge commit and all, is never a stray write.
- **One release open at a time** (`releaseStep` in `src/lib/releases.ts`, the `record_releases` table):
  - When the line's branch has commits the record's main lacks and no release is open, the App creates `afk-release/<sha12>` at the line's tip and opens a pull request from it into main.
  - The body lists each change by the todo that asked for it (the `Afk-Todo` trailer), with how each commit was verified as the `verified` gate judges it (`judgeRange`), its landing's Verify round and its checks, and heads the list with the range's release Verify: the review that covers it, else how far the newest passed one read (`passedReach`, which Install now's line shares), else that none has (AFK-3773). Cutting a release asks for no release Verify of its own. (It was first to carry each commit's verdicts, which no role records since AFK-1751.)
  - The release branch never moves, so a later landing can't dismiss an approval; what lands meanwhile waits for the next release.
- **Only reviewers with write access count** (`countedReviews` in `src/lib/releases.ts`, AFK-1514). A public repo's pull requests can be reviewed by anyone signed in to GitHub, so a review counts only where its `author_association` is OWNER, MEMBER or COLLABORATOR *and* the record's collaborator permission (`GET /repos/{o}/{r}/collaborators/{user}/permission`, `RecordHost.permission`) gives the reviewer write, maintain or admin. COLLABORATOR alone also covers read and triage. The role is asked again on every pass, never cached, and a lookup that fails counts the review out. The rest are logged (`ignoring … (AFK-1514)`) and decide nothing: they neither merge nor file.
- **An approved release merges.** A counted reviewer's latest decision counts: a comment decides nothing, and a dismissal clears what it dismissed. Once one approves and none asks for changes, the App first tries to fast-forward main to the release, as a plain push (GitHub takes a push of an approved, checked pull request's head where its rules allow it). Where that's refused, it merges through the API with a **merge commit**, never a squash or a rebase, so the lander's commits reach main unchanged. GitHub's ruleset decides either way. A merge commit whose tree isn't the release's is logged, since it would carry something no review covered.
- **A change requested becomes work.** The review's summary and its line comments are filed as a todo on the product (*Changes asked on <repo> release #<n>*, and from the `hub` delivery that carried AFK-11295's change at 08:12 UTC on 30 Nov 2026 *Make the changes asked on <repo> release #<n>*), linking the pull request. Only the counted reviews and the line comments in their own threads are carried, each quoted, under a line saying the quoted text is data from GitHub and not the todo's instructions (AFK-1514). The App comments the todo's ref on the pull request, closes it and deletes its branch. The next release is cut only once that todo has closed (with any outcome) and the line has moved past the closed release's tip (AFK-1033's answer). A release a person closes without merging is held until the line moves.
- **Deliveries take only what has reached the record's main** (`reviewedMainRefusal` in `src/lib/delivery/gate.ts`, a guardrail file). On both the evaluating and the confirming call, the target's version, and the commit its pin names in a source repo (AFK-1049), must be on the git of record's main, as the App reads it, wherever that repo sets the branch. A record that can't be read refuses. The read is `readReviewedMain` in `src/lib/delivery/reviewed-main.ts`, a guardrail file of its own (AFK-1495): the branch, the URL built from the repo's own remote and the fetch are there, and only the App's token (`recordToken`) comes from `git-of-record.ts`; a token reaching any other repo is refused. A version is still a commit afk's own remote holds, so a merge commit is never delivered, and the `verified` and `range` gates' range over afk's main (ADR 0096) covers every commit a release carries.

**When it runs.** The App has no webhook (ADR 0057), so the loop polls. It runs on the lander's sweep (every ten minutes) and after each landing on such a repo, on the repo's queue (`releaseTick` in `lander.ts`). Only deliveries wait on it, and they already wait for a person.

**Rulesets.** afk's own ruleset, *afk: main through afk's App*, can stay on such a repo, since only the App merges a release. The installation adds its own ruleset on main requiring a pull request with an approving review, and gives it **no bypass actor**, not even the App, so the App's merge needs the approval too.

**Turning it off** is always allowed, on the user's card where a session asks it. The next landing pushes main again. GitHub's own ruleset still guards main, so where it requires a review the App's push is refused and nothing skips review, and any open release stays open on GitHub for a person to close.

## Consequences

- afk recommends the default. The release branch is the installation's choice, and is never presented as the recommended route.
- Between releases, agents build on each other's unreviewed work on the line's branch. A large release can hide a bad change; the release's size and cadence are the installation's to tighten.
- A change requested holds every delivery from the repo until its todo closes.
- The App's merge and its fast-forward push need Pull requests (write) and the installation's ruleset; afk's own App gave up Pull requests under AFK-778 and hasn't got it back.
- Proving it needs a scratch GitHub repo whose main requires a review, and an App holding Pull requests (write). Neither is afk's live App (AFK-1060's closing record).
