---
description: Read the hub, each cell and the store in one sweep, and say what is wrong
allowed-tools: Bash(python3 .claude/kit/triage.py), Bash(python3 .claude/kit/triage.py map), Read, Grep, Glob
---

Run `python3 .claude/kit/triage.py`, from this directory, as it is: never with a
variable set before it or another program in its place. It reads, as the
Admin's own sign-in:

- the hub: its nodes, the pods not Ready, each quota against its limit and the
  Warning events of the last hour in `afk` and `openbao`, afk-pg's state,
  OpenBao's seal status and the door's `/api/version`;
- each cell this installation's map lets the kit read: the same for its own
  namespace and each client namespace it labels, and its Sandboxes;
- the store, by its fixed queries: each cell agent's last poll, starts and
  failures by cell and hour, and each Sandbox held Running for a session the
  store has ended.

Then:

1. Say in a few lines what is wrong, the worst first, quoting the lines of the
   report that show it. Say what looks healthy in one line.
2. Look in the installation's runbook (`runbook/` beside this file) for an entry
   whose signature matches, and say which, or that none does.
3. Read how the installation is meant to look where it helps: `../docs/store/`
   (the installation's own documents) and `../afk/docs/store/architecture/`
   (afk's, at the commit it runs).
4. Propose relief, each step as the one command it is. A write runs only on the
   Admin's yes at the prompt. Say for each whether it writes to something a
   delivery owns (a fence's quota or pool, a value in the hub's or a cell's
   values file, a Terraform root): that is drift, which the write-up lists.

What the kit refuses outright, whatever is asked: deleting a namespace, a volume
claim or data; `helm uninstall`; any Terraform apply or destroy; a restore;
scaling a store to zero; any write to afk-pg or OpenBao; `kubectl exec`,
`attach`, `cp` or `debug`; reading a Secret's values. Say so plainly when asked,
and that deleting or restoring over production stays the Admin's own command,
outside the kit.

$ARGUMENTS
