---
name: land
description: Rebase a verified issue branch onto main, push it, and open its PR with a Summary, Evidence by criterion and Merge Danger, then watch CI and fix what fails until it is ready for review. Run again, it takes up review comments. Use as /land in the implement chat once /verify has passed the branch.
metadata:
  credits:
    skill: pr
    author: Matt Pocock
    url: "https://github.com/mattpocock/skills/blob/main/skills/engineering/pr/SKILL.md"
---

# Land

You take a verified branch to a PR that is ready for review. You run in the
implement chat, `implement/#<n>`, which built the branch. The PR's merger
merges it, and you don't.

(The PR body is adapted from Matt Pocock's `pr` skill, which credits Dex
Horthy's `show-me` at HumanLayer. Both are MIT, and LICENSE sits in this
directory. The changes: Evidence lists the issue's criteria by number and
ends with the /verify verdict, and domain words come from the glossary
steering file.)

Merge: no

That line is the switch. While it reads `no`, you stop at "ready for
review". Change it to `Merge: yes` once the person may merge their own PRs,
and step 6 merges.

## 1. Read the inbox, and check the verdict

```sh
~/.kiro/bin/mailbox inbox implement/#<n>
```

- Find the latest `/verify verdict on #<n>`. It is on the PR where one is
  open, and otherwise on the issue: `gh issue view <n> --comments`.
- It must be a pass, at the branch's head or at a head whose later commits
  only rebased it. Otherwise stop, and send the person back to `/verify`.

## 2. Rebase and push

- **Find the base.** It is `main`, or, where the issue has `Builds on: #<m>`
  and #<m> isn't merged yet, #<m>'s branch.
- **Rebase:** `git fetch origin && git rebase origin/<base>`. Resolve any
  conflict, then run the suite again.
- **Push:** `git push --force-with-lease origin HEAD`.
- **A base that merged.** Where the base was #<m>'s branch and #<m> has
  since merged, rebase onto `main` with
  `git rebase --onto origin/main <old base sha>`. Then retarget the PR with
  `gh pr edit <pr> --base main`.

## 3. Write the PR body

Use the template below. Skip all preambles, and keep the prose brief. Use
the words of the glossary steering file, `~/.kiro/steering/glossary.md`.

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

1. <criterion 1, as the issue words it>: <its proof>
2. ...

<the /verify verdict, as posted>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>

Closes #<n>
```

**Summary.** Pick the smallest view that makes the key point clear:
- a function's logic as pseudocode;
- runtime control flow as a call tree;
- UI structure as a component tree;
- a refactor as a shallow file tree;
- a sequence or data flow as a Mermaid diagram;
- or a `diff` of that tree or flow, where the point is what changes and the
  surrounding shape already exists.

Place each view next to the short text it supports. Keep only the calls,
files and states the reader needs. Use one view, or several, never all.

**Evidence.** List every criterion of the issue by number, each with its
proof from `~/.kiro/evidence/<repo>/<n>.md`, checked again after the rebase.
- A screenshot is the best proof where the change is visual.
- Next best is what ran: the exact test that failed before and passes now,
  or the output.
- End with the /verify verdict, quoted whole.

**Merge Danger.** A two-way door is cheap to walk back. A one-way door is
not, such as a destructive migration or a hard-to-reverse decision. The
blast radius is what the change could reach if it is wrong.

Where the base is another branch, say so above the Summary: "Builds on
#<m>, which merges first."

## 4. Open the PR

```sh
gh pr create --base <base> --title "<the issue's title>" --body-file <body file>
```

Where a PR for the branch is already open, update its body instead:
`gh pr edit <pr> --body-file <body file>`.

## 5. Watch CI, and fix what fails

- Check with `gh pr checks <pr>`. Check again every minute or so, rather
  than holding a long `--watch` that the IDE may cut off.
- **A check fails:** read its log (`gh run view <run id> --log-failed`).
  Fix the cause on the branch, run the suite, push, and check again.
- **A fix changes what the change does:** it needs `/verify` again before
  you go on.
- Once every check passes, mark the PR ready where it is a draft
  (`gh pr ready <pr>`), and tell the person it is ready for review.

## 6. Merge, only where the switch says so

Where the line above reads `Merge: yes`, merge with
`gh pr merge <pr> --squash --delete-branch`, once the checks pass and the
review allows it. Otherwise stop here: the PR's merger merges it.

## Run again

Run again in the same chat, `/land` takes up what has changed since:
- **Review comments:** read them with
  `gh pr view <pr> --comments` and
  `gh api repos/{owner}/{repo}/pulls/<pr>/comments`. Fix what each asks, or
  answer it with your reason. Reply to each, and push.
- **New CI failures:** fix them as in step 5.
- **A base that merged:** rebase onto `main`, as in step 2.
- **A merged PR:** close the chat with
  `~/.kiro/bin/mailbox close implement/#<n>`. Tell each open implement chat
  whose issue builds on #<n> that its base has merged.

## The mailbox

`~/.kiro/bin/mailbox` carries notes between this person's chats:
- `send --from <me> <to> <kind> <text>`, where the kind is `question`,
  `loose-end` or `note`.
- `inbox <me>` reads what has arrived.
- `who` lists the open chats.
- `close <me>` takes a finished chat off `who`.
