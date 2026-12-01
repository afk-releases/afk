---
description: Write up this break for the incident todo, once afk is back
allowed-tools: Read, Grep, Glob, Write(write-ups/**), Bash(git log:*), Bash(git status)
---

Write the record of this break to `write-ups/<UTC date>-<short slug>.md` beside
this file, from this conversation alone. Once afk is back, the Admin attaches it
and the transcript to the incident todo before that todo closes, and the
runbook entry lands with them in the installation's repo.

Use these headings, in this order:

- **Seen.** What triage and each later read showed, quoting the lines that
  mattered, with the UTC time of each read.
- **Done.** Each write, in order: the command exactly as it ran, its UTC time,
  that the Admin said yes, and what it changed.
- **Drift.** Each write to something a delivery target owns: a fence's quota
  or pool, a value in the hub's or a cell's values file, a Terraform root's
  resource, a release's object. For each, the target, the value as delivered
  and as set, and which way it goes: landed in the installation's repo (the
  file and the line) or undone (the command). The incident todo closes only
  once each is one or the other, since the next delivery would otherwise put
  the delivered value back unseen.
- **The missing normal path.** What afk's own routes couldn't do here, and why
  this needed break glass. A break needed twice for the same thing wants a
  declared tool, an identity or a runbook entry, never a third break.
- **Runbook.** The entry this break adds to or changes in `runbook/`, written
  out in that directory's format, ready to land.
- **Transcript.** This conversation's file, under `~/.claude/projects/` in the
  directory named for this one, by its session id. Copy it beside the
  write-up.

Write only what this conversation shows, and say where something isn't known.
No credential, Secret value or store payload goes in it.

$ARGUMENTS
