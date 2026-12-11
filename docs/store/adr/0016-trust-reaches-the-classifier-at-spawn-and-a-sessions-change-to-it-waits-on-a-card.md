<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0016 Trust reaches the classifier at spawn, and a session's change to it waits on a card" (3190a06f-7318-4637-bf35-565a4b2ae752); change it there. -->

# 0016 Trust reaches the classifier at spawn, and a session's change to it waits on a card

**Status:** superseded by [ADR 0098](0098-every-session-runs-in-full-bypass-behind-enforced-egress.md) and AFK-1010 (epic AFK-988), 10-11 Nov 2026. Every session runs in bypass, so no classifier reads trust: auto-mode entries are no longer sent, edited or derived. `src/lib/auto-mode.ts`, the store area, Settings' Auto mode card, the ops manager's Classifier trust card and Derive trust, and `OPS_POLICY_TRUST_TASK` are gone (the task's text is kept only in `RETIRED_WAKE_TASKS`); `read_auto_mode` and `set_auto_mode` refused every call for one release, and are gone since AFK-1010's last landing, whose migration kept each owner's entries word for word as a record document in that product's own tree (folder `records`, left out of every export), then dropped the `auto_mode_entries` table. The Ops policy still changes only on the user's card, bar a change that only narrows, which since the `hub` delivery that carried AFK-13648's change at 11:57 UTC on 11 Dec 2026 is written as a notice ([0046](0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md)). What follows is the record. Accepted (AFK-163), amended (AFK-342) — see *Amendment* below. Amended again by [ADR 0049](0049-a-production-action-is-a-run-only-the-ops-manager-starts-gated-in-code.md) (AFK-498): the classifier is the gate for the Read and Disposable lanes only. A production act is gated in code: a production action that only the ops manager starts, with no production allow entry projected. Since AFK-991 that is a declared tool only the ops manager may call on a step only it may deliver to (0049 as amended).

## Context

Auto mode's classifier trusts only the working repo and its remotes by
default. It also treats anything that looks like production as a sensitive
remote target. Client work on this board kept hitting that. One client's sessions
were blocked on a read-only `kubectl get` against its prd cluster, which serves
no customers until its DNS cutover, and on merges, applies and pushes to
the client's own GitHub org.

Claude Code reads `autoMode` from three scopes: `~/.claude/settings.json`,
managed settings, and inline settings passed with `--settings` or by the Agent
SDK. It ignores `autoMode` in a repo's `.claude/settings*.json`. User settings
reach every session on the machine, so one client's trust written there would
reach another client's sessions too.

## Decision

- **Flag settings at spawn, as a file.** `sessionSettings()` in `session-manager.ts`
  puts `autoMode` beside `enableArtifact`. Scopes combine, so the user's own
  settings still apply beneath. This was verified against CLI 2.1.261: a canary
  `hard_deny` sent inline blocked a `curl` that ran without it. Since AFK-671
  the settings travel as a file, not inline: just before the CLI spawns, the runner
  writes them to
  `<AFK_HOME>/runners/<session id>.<random>.settings.json`, mode 600, one per
  CLI spawned, and passes its path to `--settings`. The file is removed when
  that CLI exits (`settings-file.ts`). Inline, the SDK wrote the whole object onto the CLI's argv, so
  `pkill -f` on any word an entry mentioned matched every live session. On
  9 Oct 2026 one probe's clean-up killed three Dos that way. The canary was rerun against
  CLI 2.1.296. With no settings, the classifier let the `curl` run in 3 of 3 runs.
  With the `hard_deny` in a file, it was denied 3 of 3, the same as inline.
- **Both altitudes, additive.** A client carries what its products share
  (source-control org, cloud accounts, cluster identity). A product carries
  facts about one deployment (what counts as production, and until when). A
  product's sessions get the client's entries, then the product's. Nothing a
  product says removes a client entry.
- **Only `environment` and `allow`**, with `$defaults` always leading each
  list. The deny lists and replacing the defaults are never offered.
- **The platform speaks too**, since AFK-297: one line of afk's own sits at
  the head of every session's `environment` list, ahead of the client's and
  the product's, saying what `request_command` is so the classifier stops
  reading its argument as an execution. It is not an entry — nobody wrote it,
  it is not in the table, and the editor does not list it. See
  [0037](0037-the-platform-tells-the-classifier-what-request-command-is.md), which also has the numbers
  and the warning that comes with them.
- **A table of entries**, `auto_mode_entries`, rather than a JSON column or a
  document. Documents are writable by any session, and each entry is edited on
  its own and records who wrote it last.
- **Truths with an end date name a todo.** Once that todo closes, or no longer
  exists, the entry lapses and is withheld at the next spawn. It fails safe:
  trust is withdrawn, never granted. Reopening the todo sends it again.
- **Sessions may write, but only past a human.** A session proposes a change
  with `set_auto_mode`, and the tool's handler parks the call on the
  permission card, as `ask_questions` does. The user approves the entry word
  for word. A decline, or an interrupt, writes nothing. The tool is not served
  where there is no session to park on. In a turn the user did not start
  (AFK-891) the card is not parked: on a product with an ops manager, a session
  that is not the ops manager is refused with a pointer to a `kind: ops`
  question (`autoModeCardRefusal`), since trust reaches the classifier through
  its trust todos; anywhere else the card is stored in the Inbox, and the user's
  Accept is spent by the session's identical call, which then writes it. In
  practice the classifier itself often stops a Do's `set_auto_mode` first, as
  `[Self-Modification]`, before afk's handler sees it.
- **Frozen at spawn.** Entries are read when the spec is built, so an edit
  reaches the next start or revival and never a running process.

## Considered and declined

- **A named document in the client tree.** Any session can edit a document,
  and an agent widening its own classifier trust is exactly what the
  classifier's Self-Modification rule guards against.
- **Gating the write with a `permissions.ask` rule and `canUseTool`.** A live
  probe showed an inline ask rule does force `canUseTool` for an in-process MCP
  tool in auto mode. But whether a human sees a trust change would then depend
  on how the CLI orders its own checks. The handler's own park depends on
  nothing.
- **An expiry date on an entry.** Cutovers slip, so a date lapses early or
  late. The todo that ends the truth is the milestone itself.
- **Listing the entries in the briefing.** Only the classifier needs them, and
  naming them to the agent invites it to lean on them. `read_auto_mode` is
  there for a session that asks.

## Consequences

- The client's and the product's Settings (`#auto-mode`, AFK-980) are where
  trust is edited, in one shared editor (`AutoModeEditor.tsx`).
- A running session never sees a change. The card and the page both say so.
- The platform cannot demonstrate the classifier's *allow* side in a test. The
  unit tests pin what is sent, and the canary probe pinned that the classifier
  reads it. `scripts/probe-classifier.mts` (AFK-297) is the standing version of
  that canary, and it carries the finding that made it necessary: the verdict
  drifts by the hour, so a handful of runs is a coin in either direction.

## Amendment (2026-09-22, AFK-342)

**One session may now widen its own trust without a card — deliberately,
and only this one case.** An ops-manager session, on a product with the
ops role switched on, writes product-level `auto_mode_entries` directly
through `set_auto_mode` (add, edit and remove alike): the handler skips the
park on `approve` and writes at once, still recording `writerSessionId` so
the entry names who. Client-level entries stay out of reach — a role
session is always product-altitude, so it structurally never reaches a
client-scoped `set_auto_mode` call in the first place. The lapse rule is
unchanged: a truth tied to a todo is withdrawn, never granted, once that
todo closes or stops existing.

**Why this reverses "sessions may write, but only past a human".** That
rule's premise was that a session editing its own classifier trust is
exactly the Self-Modification case the classifier guards against, so a
human had to be in the loop every time. Reading the store on 2026-09-22
(the numbers behind Proposal: managers and a demo cadence) found that premise
barely load-bearing in practice: of about 2,900 permission cards ever
raised, all but roughly 20 were the agent choosing to ask rather than the
classifier forcing one, and only about ten were ever a genuinely blocked
Bash command. The classifier is not what stops a session; the ask is — and
per-command asking for a class of trust the user has already settled once
is exactly the tax adr/0022's origin routing already cut for questions.

**The accepted Ops policy is the standing authorisation that makes this safe, not the
tool.** The Ops policy (AFK-342; called the Mandate until AFK-437) is a present-tense document the ops manager
drafts and the user accepts, owned by the ops manager role rather than filed
in the product's tree ([ADR 0043](0043-a-role-owns-its-documents-off-the-tree.md)).
It covers what is disposable, what is shared, what is never touched, trading windows,
and the weekly spend ceiling. **Amended by [ADR 0046](0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md):** every write to the policy, the ops manager's own included, parks on the user's card and stamps `documents.accepted_at`. The direct-write path holds only while that stamp is set; without it, the ops manager's `set_auto_mode` parks like anyone else's. `set_auto_mode`'s direct-write path only ever writes what the
policy already covers. An ops-manager session hitting something the
policy does not name proposes an amendment to the policy itself, and waits. Since AFK-687 an unattended one drafts it on a trust todo with `file_trust`, on every product, and the user answers it in the Inbox; only a turn the user started raises the policy card. It does not reach for a one-off yes through this
tool. That governs the ops manager's own writes to trust. A *Do's* one-off act that the policy does not cover is a different matter: the Do asks the user for it, and the user's answer authorises it as their words. That question waits in the Inbox on every product, a sitting product included ([0046](0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md)'s AFK-578 and AFK-687 amendments). So the human is still in the loop on every actual widening of scope,
as the original decision intended. The policy card is where that
conversation now happens, once, rather than once per command.

**The step from policy to entries is the platform's, not a habit (AFK-394).**
The classifier never reads the Ops policy, only `auto_mode_entries`. For a
day nothing turned one into the other: a client product's accepted Mandate licensed
reading its stg cluster's secrets and the product had no entries. Now every
accepted write of the ops manager's Ops policy returns
`OPS_POLICY_TRUST_TASK` (`wakes.ts`) in its result as `next`, with the policy's `acceptedAt`. The task is to make the entries
match: an environment entry per fact, an allow entry per action licensed
without a card, scoped as the policy scopes it, drifted ones edited,
unsupported ones removed, the user's own left alone, and nothing derived
from a policy with no `acceptedAt`. It is a tool
result rather than a `wakeRole` because the write gate
([0043](0043-a-role-owns-its-documents-off-the-tree.md)) means the writer is always
the live ops manager, which a wake would refuse. The role's
`docShape` carries the same rule. For a policy nobody is writing, `POST /api/products/<id>/managers/trust`
wakes the ops manager with the same task, unattended, and is refused while the role
is live. Since AFK-441 the product page offers it as **Derive trust** — on the ops
manager's tab since AFK-701 (10 Oct 2026), which replaced the single Managers
tab (since AFK-832, on the Ops manager's own page) — only where
the policy is accepted and the product has no entries at all, such as a policy a
migration accepted that nobody has written since; anywhere else, acceptance has
already handed the writer the task. The ops manager's tab (since AFK-832, its page) lists the product's
entries under the policy, with who wrote each, and lists each write the user
accepted with when. Acceptance is the structured stamp [ADR 0046](0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md) added. Before AFK-437 it was a line of prose the role could write about itself.

**Considered and declined, again:** a blanket bypass for every role,
rather than the ops manager alone (declined — accountability for "what may
be touched and when" is the ops manager's alone, per AFK-335, and nothing
else on the platform is accountable for widening trust); gating client-level
entries with an explicit check rather than relying on a role session's
altitude (declined — the session surface already makes a client-level call
unreachable from a product-altitude session, so an explicit guard would be
insurance against a case that cannot occur, not a real gate).
