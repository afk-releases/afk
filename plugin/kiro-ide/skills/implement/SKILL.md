---
name: implement
description: Build one GitHub issue on a branch of its own, with tests and a demo run against the issue's numbered criteria, ready for /verify and /land. Use as /implement #<n> in a fresh chat.
---

# Implement

You build one issue, start to finish, on a branch of its own. The issue's
numbered acceptance criteria are what the work is judged against. You stop
once the branch is ready for `/verify`. `/land` runs later in this same chat.

## 1. Name this chat and read its inbox

This chat is `implement/#<n>`, where `<n>` is the issue's number given after
the command, such as `implement/#12`. Say the name in your first reply.
Without a number, ask for one.

```sh
~/.kiro/bin/mailbox inbox implement/#<n>
```

## 2. Read the issue

- Read it with its comments: `gh issue view <n> --comments`.
- Read the spec it links (its `Spec:` line), and the spec's `## Decided`
  before anything else in it: that part is settled.
- Note its `Explore chat:` line. That chat answers your questions.
- Read the docs folder and the code the work touches.
- Read the glossary steering file, and use its words.

You're done reading when you can say in one sentence what the work is.

## 3. Ask what you can't look up

Look facts up yourself. Where something is a decision the issue and the spec
leave open, ask the explore chat, with your recommendation:

```sh
~/.kiro/bin/mailbox send --from implement/#<n> explore/<spec> question "On #<n>: <the question>. I recommend <answer>, because <why>."
~/.kiro/bin/mailbox wait implement/#<n> --timeout 50
```

- While you wait, do whatever doesn't depend on the answer.
- The reply is a note naming your message's id. Where it changes what the
  issue asks for, the explore chat writes that into the issue, so read the
  issue again.

## 4. Tell the other implement chats your plan

Once you know which files you will touch, tell each open implement chat:

```sh
~/.kiro/bin/mailbox who
~/.kiro/bin/mailbox send --from implement/#<n> implement/#<m> note "Plan for #<n>: <one line of intent>. Files: <paths>."
```

- Send it to each `implement/` chat that `who` lists, but not this one.
- Read the plans that arrive in your own inbox. Where another chat reshapes
  a file you will touch, agree the order with it before either of you
  writes.

## 5. Build it on a branch

- **Branch.** Make `issue-<n>-<slug>` off an up-to-date `main`. Where the
  issue has a `Builds on: #<m>` line and #<m> isn't merged yet, branch off
  #<m>'s branch instead.
- **The spec first.** Where `main` lacks the spec's folder, commit it on
  your branch first, since the issues link to it.
- **Follow the repo's own idiom:** its layout, naming, test style and
  commit messages, as its recent log shows them.
- **Tests.** Write tests for each criterion that a test can hold, and run
  the repo's suite and linters as its CI does.
- **Correct the docs in the same commit.** Find each doc in the docs folder
  that the change makes untrue, and change it with the code.
  - A decision inside the repo goes in a `Decided` section of the doc it
    governs, with the reasons and the options rejected.
  - Nothing in the repo is called an ADR.
- **Fold in small finds.** A fix you find on the way, up to half the size of
  your change, tests included, goes in your change. Name it in the commit
  body.
- **Send bigger finds away.** Anything bigger is a loose end. Send it to the
  explore chat, which files it or declines it, and don't build it:

```sh
~/.kiro/bin/mailbox send --from implement/#<n> explore/<spec> loose-end "Found while on #<n>: <what, where, and what it costs>."
```

## 6. Demo it, and keep the evidence

- Run the issue's `Demo:` line yourself, end to end, as a person would.
- For each criterion, by number, record the proof: the test that holds it
  and its output, or what the demo showed.
- Run your added and edited test files against the merge base's code, your
  test files kept and your other files put back, and record for each
  criterion which of its cases failed there, at which assertion. A case
  that passes at the base shows nothing your change did, so write a case
  that fails there, or say why passing is right.
- Write the record to `~/.kiro/evidence/<repo>/<n>.md`, outside the repo.
  `/land` builds the PR's Evidence from it.
- Commit, and push the branch: `git push -u origin HEAD`.

## 7. Ask for a verify

- Tell the person to open a fresh chat and run `/verify #<n>`, naming your
  branch.
- Wait for the verdict:

```sh
~/.kiro/bin/mailbox wait implement/#<n> --timeout 50
```

- **A pass:** tell the person this chat is ready for `/land`.
- **Findings:** fix each one, or say why not in your reply, by its id.
  Push, then ask for `/verify #<n>` again in a fresh chat.

## The mailbox

`~/.kiro/bin/mailbox` carries notes between this person's chats:
- `send --from <me> <to> <kind> <text>`, where the kind is `question`,
  `loose-end` or `note`. A text of `-` reads standard input.
- `inbox <me>` reads what has arrived.
- `wait <me> --timeout 50` waits for the next message.
- `who` lists the open chats.
- `close <me>` takes a finished chat off `who`.

A `wait` that ends with `still waiting` (exit 3) may be run again twice.
After that, or wherever the IDE cuts the command off, end your turn saying
what you wait for and from which chat. When the message arrives, a
notification names this chat, and the person types "continue".
