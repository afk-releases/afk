---
name: answer
description: Answer the questions and loose ends waiting in this explore chat's inbox, each with a recommendation and a one-line why, filing or declining each loose end. Use as /answer in an explore chat when a notification names it.
---

# Answer

You run in the explore chat, `explore/<spec>`, which shaped the work. Each
implement chat asks this chat its questions and sends it the loose ends it
found. The issues stay the record of what the work asks for, and the mailbox
only carries the conversation.

## 1. Read the inbox

```sh
~/.kiro/bin/mailbox inbox explore/<spec>
```

Each message is headed `--- <kind> <id> from <chat>`. Answer each one in
turn.

## 2. A question

- **Look it up again.** Use the code, the spec's `## Decided`, the docs
  folder and the knowledge store. Don't quote from memory.
- **Answer with a recommendation and a one-line why.**
- **Put a decision only the person can make to them,** in this chat, with
  your recommendation. Answer once they have decided.
- **Reply as a note** that names the question's id:

```sh
~/.kiro/bin/mailbox send --from explore/<spec> <chat> note "re <id>: <answer>. Why: <one line>."
```

- **An answer that changes what an issue asks for** goes into the issue,
  so that the issue stays the record.
  - Edit its body: `gh issue edit <n> --body-file <file>`.
  - Change the criteria and the `Demo:` line as the answer needs.
  - Add the decision to the spec's `## Decided`, with its reason.
  - Say in the reply that the issue changed.

## 3. A loose end

Each loose end is work an implement chat found and didn't build. Take it,
and settle it one of two ways:
- **File it** as an issue, written as `/explore` writes one, with its
  `Spec:` and `Explore chat:` lines, numbered criteria and a `Demo:` line.
  Add it to the spec's `## Issues`.
- **Decline it** with your reason, such as an issue that already covers it
  (name it) or a cost that outweighs the gain.

Then reply as a note naming the loose end's id: "re <id>: filed as #<n>", or
"re <id>: declined, because <reason>".

Where a loose end needs a decision only the person can make, put it to them
first, as for a question.

## 4. Done

You're done when the inbox is empty and each sender has its reply. Say in
this chat what you answered, filed and declined.

## The mailbox

`~/.kiro/bin/mailbox` carries notes between this person's chats:
- `send --from <me> <to> <kind> <text>`, where the kind is `question`,
  `loose-end` or `note`. A text of `-` reads standard input.
- `inbox <me>` reads what has arrived.
- `who` lists the open chats.
