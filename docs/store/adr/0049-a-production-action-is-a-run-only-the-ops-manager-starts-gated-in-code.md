<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0049 A production action is a run only the ops manager starts, gated in code" (a0e99a4c-d607-4e1d-9c4c-746ff358304c); change it there. -->

# 0049 A production action is a run only the ops manager starts, gated in code

> **Amended 14 Oct 2026 by AFK-991 (T8 of AFK-988's plan): production actions are declared tools now.** An operation on a delivered environment is a **declared tool** (`set_tool`, `call_tool`, `src/lib/declared-tools.ts`). It is one command, run with no shell inside the workload already deployed at a step (a `kubernetes` delivery target), as a credential the declaration names. The declaration sits in afk's store (`declared_tools`) and is written only on the user's card (`DECLARED_TOOL_CARD`, `mcp__harness__declared_tool`), which replaced `PRODUCTION_ACTION_TOOL`.
>
> **Who may call a tool is each step's `jobs`, accepted on that card.** On a step only the ops manager may deliver to, by the accepted policy's `deliver:` line (prd), a tool is the ops manager's alone. `set_tool` refuses any other job there, and `call_tool` checks again at every call. That job list replaces this ADR's gate (role on, policy accepted, `prod_actions` naming the action). `prod_actions` is still parsed so an older policy reads, but it gates nothing.
>
> **Amended 9 Nov 2026 by AFK-5515: afk itself, for a soak's restarts.** A step's `jobs` may also list `afk`, which is no session's job: afk calls the tool itself, with no session, to make a staging place carry the restarts the accepted Ops policy's own `soak:` line names (`soak: stg 2h, … restarts 2 with restart-stg`, [0064 as amended](0064/amendments-of-8-9-nov-the-release-ladders-places-watch-soak-and-candidates.md)). `set_tool` takes `afk` only on a staging place (`place.rung: staging`), where it may stand beside the ops manager on a step only the ops manager may deliver to; on any other place, prd included, it refuses the declaration. Listing it is a declaration like any other, so it waits on the user's card. Each call is a `tool_calls` row with job `afk` and no session.
>
> **Every attempt is a `tool_calls` row:** ran, refused, stored for the user's yes, or declined, with its session, job, arguments, argv, exit code and output tail. A delivery's backup and rehearsal evidence reads those rows (0064 as amended).
>
> A run flagged `production` never starts any more. Since AFK-2282 no run on the host starts at all: `product-run.ts` is gone, afk no longer reads `product_runs`, and `set_run` and `remove_run`, which refused every call (`RUNS_RETIRED`) until AFK-2282's part 5, are gone, so the card below never comes. `production_action_runs` stays as the history of what ran before. The card, the start gate (`production-actions.ts`), the audit header and `move_repo`'s per-action cards are gone. No production action existed on the real board when they were retired. What follows is the record of the mechanism as it was.

> **Amended 12 Oct 2026 by [0064](0064-a-delivered-environment-changes-only-through-a-delivery-judged-in-code-by-the-ops-policys-deliver-lines.md) (AFK-636).** A version change to a delivered environment (a promote, a revert, a deploy, an apply) is a **delivery** now, not a production action: any session the Ops policy's `deliver:` lines name starts one, and code judges it. A production action is only an **operation**: an act on a delivered environment that changes no version, such as a backup or a restore rehearsal. Everything below still holds for operations, and their records in `production_action_runs` are evidence a delivery's judge reads (a destructive migration needs a fresh backup and a passed rehearsal). The `promote` and `revert` named below as examples are deliveries.

Status: accepted, 2026-10-01 (AFK-498, part of AFK-435's plan, Proposal: the ops manager on a product with production, *Consent within the policy*). Amends [0016](0016-trust-reaches-the-classifier-at-spawn-and-a-sessions-change-to-it-waits-on-a-card.md)'s account of how trust works, and builds on [0046](0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md).

## Context

0016 says trust reaches a session through the classifier: entries projected at spawn, and the classifier reads them. AFK-436 (finding) measured where that stops holding:
- A role's yes cleared a block 1 time in 16.
- An allow entry cleared a production push 12 times in 20, and the rate drifted within the hour.
- An allow entry reaches every session on the product, so a production allow would clear a Do's push as readily as the ops manager's.

The ops manager runs production acts unattended (the plan's Decided item 1), so it needs a gate that holds every time and knows who is asking. afk's own tools skip the classifier (`autoAllowToolPrefixes: ["mcp__harness__"]`). So a gate written into one of those tools is code, and it is exact.

## Decision

**A production action is a run flagged `production`** (`product_runs.production`, migration 68). It reuses the runs mechanism: one command in one repo, its output tail, its state, its Stop. It is always a one-shot. The fan-out never starts or bounces one, and an unnamed `stop_run` leaves a live one alone, so "go quiet" never cuts a promote in half.

**Starting one is gated in code** (`production-actions.ts`, `productionGate`). It starts only through `start_run` (or `restart_run`) naming it, with a `reason`, and only when all of these hold:
- the starting session's job is `ops_manager`;
- the role is on for the product;
- the product's Ops policy is accepted (`accepted_at`, 0046);
- the policy's fenced `ops-schedule` block names the action in `prod_actions` (for example `prod_actions: [promote, revert]`). That block is the same one AFK-440's wakes read, so there is one structured source under one acceptance.

Every other caller is refused, with the reason and who to ask: a Do, any other role, an exploration, and the app's own run route (`POST /api/products/<id>/run`). The route can't tell the user from a session with curl, so it refuses everyone. The ordinary start path (`startRuns`, `restartRuns`) refuses a production run outright. The gated start goes through a separate function (`startProductionAction`), so no ordinary caller can reach it by accident. A named stop is the ops manager's, or the user's from the app, where Stop stays as the brake. Archiving, moving or renaming a repo stops its runs, so each of those is refused while a production action in the repo is running. That check is in `product-workspace.ts`, so it reaches the tools and the HTTP routes alike. A `move_repo` that carries a production action declares it on the target product, so it waits on the user's card once per action.

**Every start is logged.** `production_action_runs` (migration 68) gets a row before the process spawns. The row holds the run, the command as it ran, the session, its job and the reason. The row is closed at exit with the exit code and the last 200 lines of output. A start that never spawned is closed with why. The run's own tail opens with a `⚑ production action started by … — reason: …` line. `recentProductionActionRuns` is what the ops manager's tab (AFK-441; its own tab since AFK-701) lists.

**Declaring, changing or removing one waits on the user's card**, word for word, under `PRODUCTION_ACTION_TOOL` (`mcp__harness__production_action`). This is the same park 0046 uses for the policy (`approveProposal`). It covers:
- `set_run` with `production: true`;
- any `set_run` on an existing production action, including one that turns the flag off;
- `remove_run` of one.

A No writes nothing and returns the reason. If the run changed while the card was waiting, the write is refused. A surface with no card can't do any of these. Any session may propose. Only the user's yes writes. The card follows the policy card and was not drawn. In a turn the user did not start (AFK-891), the card is stored in the Inbox instead of holding the session (a `deferred_questions` row carrying `card`), the call returns at once, and a Do parks; Accept leaves a one-time acceptance that the session's identical call spends, so the write happens on that call, and a call that no longer matches it (the run moved meanwhile) is refused. `move_repo` stores one card per carried action the same way, one call at a time.

## What this changes in 0016's account

Trust now reaches an act two ways. For the Read and Disposable lanes it is still the classifier, reading entries projected from the accepted policy. **For a production act it is code**: afk's tool checks the job, the accepted policy and the action's name on every call. No production allow entry is projected (AFK-439). A Do running the raw `git push … prd` in its own shell meets the classifier's default `[Production Deploy]` refusal (0 of 12 in AFK-436's baseline) as a backstop. A product's own git-identity fence is the lock. ArgoCD's sync window still enforces service hours on the cluster, whatever afk decides.

## Considered and declined

- **A production allow entry projected into the ops manager's session only.** Narrower than today's product-wide entries, but it would still be the classifier deciding, and a production push behind an entry cleared 12 times in 20.
- **Letting the app's Start run one.** The route can't distinguish the user from a session using curl, so a code gate with a curl-able side door would be a classifier gate again.
- **A run's output as the only log.** It is an in-memory ring buffer that a restart wipes. Who started a production act, and why, is an audit record.
- **A separate kind of thing beside runs.** A production action needs everything a one-shot already has (a tail, a state, a Stop), so it is a flag on a run rather than a parallel mechanism.

## Limits

Every session runs as one OS user (the plan's 2026-10-01 correction). A session that runs the action's command in its own shell, rather than through `start_run`, is not stopped by this gate. It meets the classifier and the credential and git fences instead. What this ADR makes exact is the act afk performs, not every act the machine could perform.
