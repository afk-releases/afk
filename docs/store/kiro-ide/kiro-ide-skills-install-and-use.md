<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Kiro IDE skills: install and use" (cc1d8da9-9910-4410-abca-f6fcafcef7e0); change it there. -->

# Kiro IDE skills: install and use

The Kiro IDE pack brings afk's way of working into Kiro's IDE as six slash commands a person runs by hand. It is a bridge for a client project afk doesn't run yet (milestone AFK-2674), and AFK-8218 removes it once that milestone closes. Nothing in it needs an MCP server, an API key or afk itself: each skill runs inside Kiro's own chat, with `gh` and git on the Mac.

It lives in afk's repo under `plugin/kiro-ide/` (AFK-8217):

| Path | What it is |
|---|---|
| `skills/explore/SKILL.md` | `/explore`: questions the person until the work is clear, writes a Kiro spec (`.kiro/specs/<spec>/requirements.md` opening with `## Decided`, and `design.md`, no `tasks.md`), and files each task as a GitHub issue with numbered criteria and a `Demo:` line. Stops on a cross-system choice until an ADR is settled in Confluence. |
| `skills/design/SKILL.md` | `/design`: draws each changed screen as an HTML board with `notes.md`, in `.kiro/specs/<spec>/design/`. |
| `skills/implement/SKILL.md` | `/implement #<n>`: one issue on a branch, with tests, docs corrected in the same commit, a demo, and evidence per criterion in `~/.kiro/evidence/<repo>/<n>.md`. |
| `skills/verify/SKILL.md` | `/verify #<n>` (or `/verify spec <spec>`): a fresh chat that judges the diff against the issue's criteria and the repo's own rules, and posts its verdict on the PR, or on the issue before there is one. |
| `skills/land/SKILL.md`, `LICENSE` | `/land`: rebases, pushes and opens the PR (Summary, Evidence by criterion ending with the verdict, Merge Danger, `Closes #<n>`), watches CI and stops at ready for review. Its `Merge: no` line is the switch that lets it merge. The PR body is adapted from Matt Pocock's MIT `pr` skill, which credits HumanLayer's `show-me`. |
| `skills/answer/SKILL.md` | `/answer`, in the explore chat: answers each waiting question with a recommendation and a one-line why, and files or declines each loose end. |
| `steering/glossary.md` | Always included: the project's words, with the ADR line. |
| `steering/knowledge.md` | Manual: the commands that search the knowledge store and fetch a Confluence page. The skills read it by path. |
| `bin/mailbox` | POSIX sh. Carries questions, loose ends and notes between chats. |

## Install

Kiro's IDE reads skills from `~/.kiro/skills/` and steering from `~/.kiro/steering/`, and offers each skill as a `/` command in chat ([Kiro: Skills](https://kiro.dev/docs/skills/), [Kiro: Steering](https://kiro.dev/docs/steering/)). The pack installs globally, so nothing of it lands in the client's repo. On the Mac, from a checkout of afk's repo:

```sh
mkdir -p ~/.kiro/skills ~/.kiro/steering ~/.kiro/bin
cp -R plugin/kiro-ide/skills/* ~/.kiro/skills/
cp plugin/kiro-ide/steering/glossary.md plugin/kiro-ide/steering/knowledge.md ~/.kiro/steering/
cp plugin/kiro-ide/bin/mailbox ~/.kiro/bin/ && chmod +x ~/.kiro/bin/mailbox
```

`gh` must be installed and signed in (`gh auth status`).

Installing on the client's Mac is the person's own act: no afk session reaches it.

## Fill in the steering

- **`~/.kiro/steering/glossary.md`**: replace the `<term>` line with the project's words, one line each, with the words to avoid. Keep the ADR line as it is.
- **`~/.kiro/steering/knowledge.md`**: replace each placeholder with the real command: the search over the knowledge store, how to tell an entry is stale, and the script that fetches a Confluence page. Keep the headings, which the skills look for.

## The loop, from /explore to /land

1. **New chat, `/explore <the idea>`.** The chat names itself `explore/<spec>`, asks one question at a time with a recommendation, and ends with issues filed and the order to start them. Leave this chat open.
2. **New chat per issue, `/implement #<n>`.** The chat is `implement/#<n>`. It commits the spec on its branch where main lacks it, and sends its plan to the other open implement chats.
3. **When it asks the explore chat something,** it waits with `mailbox wait … --timeout 50`, up to three times, then ends its turn saying what it waits for. A notification names the explore chat: type `/answer` there. When the notification then names `implement/#<n>`, type `continue` in that chat.
4. **New chat, `/verify #<n>`,** once the implement chat says it is pushed. Never run it in the implementing chat. Its verdict goes on the issue (or the PR) and to the implement chat. Findings go back to step 2 in the same implement chat, and then to a fresh `/verify`.
5. **In the implement chat, `/land`.** It opens the PR and stops at ready for review, for the PR's merger to merge. Run `/land` again in that chat to take up review comments, new CI failures, or a base branch that has merged.

The mailbox's own commands, which the skills run for you: `mailbox send --from <me> <to> <question|loose-end|note> <text>` (`-` reads the text from standard input), `inbox <me>`, `wait <me> [--timeout <s>]` (exit 3 means still waiting), `who` and `close <me>`. Messages are files under `~/.kiro-mailbox/` (`MAILBOX_DIR` moves it). A message that reaches a chat marked waiting raises a macOS notification through `osascript`.

## Decided

- **Skills, not steering files, for the six commands**, since Kiro's IDE loads `SKILL.md` and offers each as a slash command. Rejected: steering files with `inclusion: manual`, which a person pulls in with `#`, kept as the fallback had the IDE lacked skills.
- **Global steering in `~/.kiro/steering/`**, since the Mac serves one client whose words span its repos, and so nothing of the pack lands in the client's repo. Rejected: the repo's `.kiro/steering/`.
- **`mailbox` in POSIX sh**, since a bare Mac ships `/bin/sh` and stubs `python3` until Xcode's tools are installed. Rejected: Python 3.
- **The verdict goes on the PR where one is open, and otherwise on the issue**, since `/land` opens the PR after `/verify` runs. Rejected: a draft PR from `/implement`, which adds a step and early notifications.
