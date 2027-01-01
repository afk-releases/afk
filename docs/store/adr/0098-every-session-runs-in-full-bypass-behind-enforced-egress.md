<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0098 Every session runs in full bypass behind enforced egress" (e55b812a-4c39-428a-b04a-bd5748d32c76); change it there. -->

# 0098 Every session runs in full bypass behind enforced egress

**Status:** accepted. AFK-1008 (T7 of AFK-988's plan, re-scoped by AFK-2518 on Laurence's word), 25 Oct 2026. Licensed by the Ops-policy amendment AFK-2706. The matching Security standard amendments are AFK-2710 and AFK-2711. It amends [ADR 0072](0072/the-decision.md) (item 7) and [ADR 0091](0091-a-products-allow-list-lives-in-afks-store-and-changes-on-the-security-leads-verdict-or-a-persons-edit.md) (item 6).

## Why

AFK-988's plan made the pod, its credentials and its egress the boundary, rather than Claude Code's auto-mode classifier (Decided 1). It first had each product switch to that one at a time, on a card (Decided 6 and 17). On 25 Oct Laurence settled it otherwise: "we only need the auto mode classifier when tasks are in process mode … with no user switch" (AFK-2518's plan, Decided 11). A session in a cell's pod is held by the pod. A session running as a process on a Mac shares its user's reach, and only the classifier holds it there.

## What was decided

- **Placement decides the mode.** On a hub every session runs as a Sandbox in a cell (`cellQuery`), and nowhere else does any. So `sessionsInCells()` (`src/lib/guardrails/approval.ts`, reading `onHub()`) decides both the query adapter and the permission mode, and they can never disagree.
  - **In a cell:** `permissionMode: "bypassPermissions"` with `allowDangerouslySkipPermissions`. There is no classifier, and no card for a call. Bypass still leaves Claude Code a few checks of its own that reach `canUseTool`, such as the one for a `sh -c` script it could not check for removals. In a cell, `canUseToolFor` declines each at once with Claude Code's reason and the way round it, and records it as `permission_declined` (AFK-4925). The pod runs as uid 1000, with `runAsNonRoot` and every capability dropped (`cell-agent/templates.mts`).
  - **As a Mac process** (the M5's board, its `npm run tier` integration run, scratch and rehearsal tiers): `auto`, with the product's auto-mode entries and the cards behind them, until AFK-2282 removed the Mac shape. Since its part 4 (afk 5301557, 10 Nov 2026), a session off a hub starts only on a scripted account, which calls no model, as the dev server's local runner; a real account's start there fails with "a session needs a cell" (`scriptedOnlyOffHub`).
  - **Since AFK-1010, every session is spawned in bypass,** the dev server's scripted ones included, so no session runs in auto mode and `canUseToolFor` declines Claude Code's own checks everywhere. `sessionsInCells()` still picks the query adapter and whether the deny list applies.
  - `src/lib/hub.ts` is listed in `.afk/guardrails.yaml`, since `onHub()` decides the adapter and the deny list.
- **The init guard wants `bypassPermissions`** (`checkInit`), on any model, which is what lets AFK-1067 offer Bedrock's other models to cell sessions. Until AFK-1010 it wanted `auto` off a hub.
- **A short deny list, as a guard and never the fence** (`src/lib/guardrails/deny-list.ts`). It is a PreToolUse hook on Bash, and on kiro-cli's `run_command` and `execute_bash` (AFK-6743), that afk's server runs for a cell session, after the checkout guard. On a Kiro session the runner runs it in each permission answer (`guardrails/acp-hooks.ts`). It is not one of the plugin's hooks, and it adds no auto-mode deny entry. It refuses the two footguns that lose a session's own work mid-task, which the pod doesn't stop:
  1. a recursive `rm`, or a `find … -delete` with no test to pick what it deletes, whose target is the session's working directory, a directory above it, its scratch root (`/afk-disk/scratch` since AFK-8121, `/tmp/afk-scratch` before), its HOME (`/afk-disk/home`) or `/`, or every entry of one of them;
  2. `kill` of pid 1, 0 or -1, or `pkill`/`killall` of node or claude. Since the `hub` delivery that carried AFK-15351's change at 11:20 UTC on 1 Jan 2027 (AFK-15368 reads it live), also a `pkill`, a `killall`, or a `kill` after a `pgrep`, that matches pid 1, the runner or the CLI by name or by command line (`runner-kill.ts`), since pid 1 has its whole script on its line and `pkill -f "while :"` ended the session. It matches as procps does, and lets through a pattern a variable fills, one that could backtrack without limit or has an interval (`{2,9}`), one narrowed by a parent, a group or a session, and one past the points a whole command's patterns share (`COMMAND_POINTS`: 36 patterns of plain words, or four of the dearest judged). A `kill` after a matching `pgrep` goes through where its pids are numbers, jobs, `$!` or variables the line assigns only from `$!`, with no `for` or `read` filling them too, and is refused with any other, wherever those came from.

  From AFK-7613 to AFK-9773 it also refused a verbose or tracing `curl` through the gateway's proxy, since every cell pod's proxy variables carried the session's gateway token as their password and such a curl printed it into the model's context. Since AFK-9773 the proxy variables name a forwarder in the session's runner, with no credential, so that rule is gone.

  It reads into `bash -c` and past `sudo`/`env`/`timeout`/`nice`/`stdbuf`/`ionice`/assignments, with their options' values and `timeout`'s duration (AFK-7668), and lets through what it can't resolve (an unknown variable, a glob below the last part). AFK-870 kept it short at AFK-1008's grilling: git's resets and cleans are routine in a Do, afk's remote already fences a push, and work lost to them is recoverable from the session's disk and transcript.
- **Every allow-list is enforced; only research is open.** The `egress-enforced:<product>` setting is gone. In every cell's orders (`gateway/orders.ts`), the following are sent `open: false`:
  - every product variant, each job's, its checks' and builds';
  - a client's own variants: its client-level sessions, which read every product in their client, and the checks placed under it.

  A research variant alone is open, since the open web is what it is for. It holds no data, and afk's own judge checks every request first (AFK-1007, `research-check.ts`). The orders keep the `open` field, so no cell chart release was needed. Settings' Allow-list card and `list_egress` no longer say whether a list is enforced.
- **Research requests stay judged by afk's own judge** for every job, as before. Explorations have no classifier as a second layer any more (Decided 5 as corrected).
- **afk's "Hold guardrail changes" goes on after this landing,** through the ops manager. From then on, a change to any file above waits for the Security lead's verdict (a Guardrail approver's until AFK-2863, 26 Oct 2026).

## What enforces each Ops-policy fence in a cell

The full table is AFK-1008's brief. In short:
- **The pod and the gateway:** afk-pg and the board's secrets, which a pod can't reach or doesn't hold. The gateway refuses cluster names, IP literals and dotless names (AFK-1560).
- **The gateway:** the git of record. GitHub, ghcr.io and the registries are inspected with reads alone allowed (AFK-1561), and a push goes only to afk's remote, whose hook fences the namespace.
- **Credentials:** the clouds and clusters. A pod holds placeholders the gateway swaps in, and from AFK-815 no session credential can change production.
- **A held guardrail:** "no session answers a card", since a runner token reaches only its own runner's routes (`runnerReaches`, `sign-in.ts`). Likewise the kill switch, retention and link codes.
- **The pod and the hook:** stopping a process by name.
- **Moot in a cell:** the Mac's own fences (the M5's cluster, Colima, LaunchAgents, the Keychain). Auto-mode entries reach no session anywhere since AFK-1010, which retired them.

**One gap is held only by the policy's words** (the ops manager, at AFK-2706). The sessions' kubectl identity on a cell (`afk-sessions-kube`, its `narrow` role) can read pods' logs and ConfigMaps in every namespace except Secrets. So on a shared cell it can read other clients' session, check and delivery namespaces, and it can exec into pods in product afk's own environments. In a cell with no classifier, those reads are held only by the session's briefing and the record of its calls. AFK-2708 closes them by RBAC, under trust AFK-2717.

## How it was proved

**Before landing**, as AFK-2706 licenses:
- **The suite.** The deny list's verdicts and its hook; the mode, the hooks and the init guard on a hub and off one (`session-manager-*.test.ts`); the orders, with every variant but research closed (`egress.test.ts`); Check on a hub.
- **A scripted Mac-process session** on a scratch server still reports `permissionMode: auto`.
- **The real Claude Code CLI**, spawned headless through the SDK exactly as a hub spawn is (bypass, the flag, afk's refusal hooks), against a mock Messages API on loopback with a fake key and no live model. `init` reported `bypassPermissions`, the hook denied `rm -rf .`, and `ls` ran.

**After landing,** on the fixture hub, once AFK-1525 has closed:
- a Do, a role and an exploration each run in full bypass in pods, with no card;
- a deny-list call is refused;
- an exploration's research request is judged;
- an unlisted host is refused at the gateway to a bypass Do and to an exploration.

## Rejected

- **A per-product switch on the user's card** (AFK-988's Decided 6). Laurence withdrew it: placement already says which sessions the classifier is needed for.
- **Keeping explorations in auto mode** as a second layer over research (Decided 5). afk's own judge sees every request, and an exploration in a cell is held by its pod as a Do is.
- **Leaving client-level sessions open.** They read every product in their client, so open egress there would be the widest hole left.
- **The deny list in afk's plugin** or as auto-mode deny entries. The Ops policy forbids a deny list there, and in bypass mode the classifier never runs anyway.
- **Git's resets, cleans and force-pushes on the deny list.** They're routine, and the remote already fences pushes.
