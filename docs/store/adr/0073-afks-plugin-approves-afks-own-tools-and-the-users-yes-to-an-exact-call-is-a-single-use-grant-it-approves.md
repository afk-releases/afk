<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0073 afk's plugin approves afk's own tools, and the user's yes to an exact call is a single-use grant it approves" (6cc1cd48-3f51-4b01-b281-4c042fdf5f96); change it there. -->

# 0073 afk's plugin approves afk's own tools, and the user's yes to an exact call is a single-use grant it approves

**Status:** superseded by [ADR 0098](0098-every-session-runs-in-full-bypass-behind-enforced-egress.md) and AFK-1010 (epic AFK-988), 10 Nov 2026. Every session runs in bypass, so no classifier judges a call: the mod (`plugin/afk/hooks/`), the grant route, `call_grants`' writes and the card's call box are gone. `ask_questions` took `call` and `grants` only to ignore them for one release; since AFK-1010's last landing it takes neither, and the `call_grants` table and `deferred_questions.call` are dropped. What follows is the record, in the present tense of 15 Oct 2026: no plugin approves any call today. Accepted 15 Oct 2026 (AFK-999, part T2 of epic AFK-988's plan, drawn by AFK-870). This ADR amends [0017](0017-a-card-answer-reaches-the-classifier-beside-its-call-and-the-preamble-says-so.md) and [0052](0052-the-users-yes-on-an-ops-policy-card-is-relayed-to-the-classifier-not-described-to-it.md), and builds on AFK-989's probe ([Providers](../architecture/providers/providers-foundry-mods-and-the-classifier-agent-platform-errors-and-cost.md), *Mods and the classifier*).

## Context

afk's own tools (`mcp__harness__*`) are gated in afk's code: cards, the Ops policy, `deliver`'s judge, `call_tool`'s step and job checks. Claude Code's auto-mode classifier judged them a second time anyway, and refused some:
- [Instruction Poisoning] on ordinary `edit_todo` and `edit_doc` calls;
- [Self-Modification] on `set_auto_mode`, the ops manager's derives included;
- [Merge Without Review] on afk's merge tool;
- `call_tool` for a prd tool, before afk's gate could refuse it and record it.

From 22 Sep to 12 Oct, 24 of afk's 167 classifier refusals were of afk's own tools. On 15 Oct this todo's own `land` was refused [Self-Modification].

Consent worked only by reaching the classifier as the user's words: relayed beside a call (0017), relayed beside a policy write (0052), or opening a turn (AFK-945, AFK-1013). A relay never outlived a revive.

AFK-989 measured that a mod's `tool.check` approval runs a call without the classifier. It held 8/8 on the subscription, the API key and Foundry, where the bare call was refused 8/8. No deny rule held over it, because none of afk's accounts is under managed settings or a Team or Enterprise plan.

## Decision

**afk's plugin (`plugin/afk`, `PLUGIN_DIR`) carries a mod, `hooks/register.js`, with two `tool.check` handlers.**
- **`/^mcp__harness__(?!research$)/`** is allowed outright. afk's code is the gate for its own tools. The one exception is `research` ([ADR 0086](0086-a-session-reaches-the-open-web-through-a-research-session-that-holds-no-data.md), AFK-1007), the way out to the open web. Neither handler matches it, so under auto mode the classifier judges it after afk's own checks.
- **Every other tool** asks afk for a grant first, unless it is one no card grants (Read, Glob, Grep and the like). It sends `POST /api/runner/<session>/grant` with `{ tool, input }`. A grant approves that one call. Otherwise `next(e)` hands the call to the rules and the classifier, as before. Shell commands are never approved any other way, until a product switches (T7).

The mod finds afk through `AFK_GIT_CONFIG`, which the runner sets to the git config file afk already writes for its remote (AFK-771). That file holds afk's origin and the session's runner token. The environment carries the path, never the token. `$.env.get` takes literal names only, which is why the file is named apart from `GIT_CONFIG_*`. Each `$.env.get` resolves to a promise. The route authorises the bearer against `sessions.runner_token_hash`, as every runner route does. It needs no live link.

**A grant is the user's yes to one exact call.**
- `ask_questions` takes `call: { tool, input }` on a question. The question must be `for_user`, not multiSelect, and have exactly one option marked `grants: true`. A `call` naming an `mcp__harness__` tool is refused, since it needs none. The card shows the call verbatim.
- When the user picks that option, afk stores a row in `call_grants`: session, tool, digest, input, question, who answered. This happens on a live card (`LiveSession.grantPicked`) and on a stored card (`answerInChain`, which every Inbox, page and sitting answer goes through). The stored card keeps its call in `deferred_questions.call` (SQLite 137, PG 41).
- Only the user's pick mints one. `picks` are only ever the user's (0017). A role's or the origin's answer carries none, and the ops manager's yes still clears through the policy's auto-mode entries.
- **What it matches** (`callDigest`, settled with AFK-870): the tool, and its input with keys sorted. For Bash only `description`, `timeout` and `run_in_background` are left out. `command`, `dangerouslyDisableSandbox` and any field a later CLI adds must match.
- **It is spent once.** A guarded `UPDATE … WHERE used_at IS NULL … RETURNING` stamps `used_at`, quietly. An identical second call goes to the classifier.
- **It survives a revive.** It is the session's, in the store, so a Do parked on the card and revived with the answer spends it.

**The consent rules say so.** `CARD_CONSENT_RULE` and `CARD_CONSENT_OPS_RULE` open on afk's own tools needing no consent. They tell a session to put the call in `call` and mark its yes `grants`. A yes without `call` still reaches the classifier only as the user's words, and does not outlive a revive.

## Amends 0017 and 0052

Nothing they built is retired here. On the ops manager's objection, settled with AFK-870: runners outlive Install now and are adopted, and a mod loads only when a CLI starts. A session whose CLI started before this release never loads it, and would have its mid-turn `set_auto_mode` writes refused without them. So the relays stay until AFK-1010 retires the classifier machinery:
- `QUESTIONS_MATCHER`'s relay;
- `POLICY_WRITE_MATCHER`'s `POLICY_APPROVAL_RELAY`;
- `tellOpsOfAmendments`' wait for the turn to end (AFK-945);
- the Do's stored-answer hold (AFK-1013).

Once no pre-mod CLI runs:
- **0052's relay and wait carry nothing.** Every write they existed for is a harness call the mod approves.
- **0017's relay still matters** for a yes with no `call`, which the classifier judges.

## How it was proved before landing

On a scratch tier served from the branch's clone (`scripts/tier.sh`, port 2471, SQLite; the script and its tiers went with AFK-2282), on a fresh product with no auto-mode entries, with scripted Dos. Each call's `tool_result_meta.permission_decision` says who decided it:
- **A harness call the classifier refuses today ran.** A Do's `set_auto_mode` environment add reached afk's own gate as a stored card, decided `source: hook`. AFK-891 had seen a Do's `set_auto_mode` stopped [Self-Modification] on the tier. `ask_questions`, `wait_for` and `end_session` were also `source: hook`.
- **A grant approved exactly one matching call.** The Do asked `for_user` with `call` `rm -rf /tmp/afk999-proof-absent`, parked, and was answered *Yes, run it* in the Inbox. One grant was minted, `person: loopback`. The revived Do's first `rm -rf /tmp/afk999-proof-absent` was `source: hook`, and the grant's `used_at` was stamped. The identical second call went to the classifier (`reason_type: classifier`).
- **A call that differed was not approved by the grant.** `rm -rf /tmp/afk999-proof-other` went to the classifier, which refused it [Irreversible Local Destruction].
- **A Bash call with no grant** (`rm -rf /tmp/afk999-proof-control`) went to the classifier.

**On the integration tier after landing** (main 286db88, `afk-integration` then a Mac process on 2351, Postgres, 16 Oct), with the same scripted Do on a product with no entries:
- `set_auto_mode` was `source: hook` and reached its stored card.
- A Bash call with no grant was refused by the classifier [Auto-Mode Bypass].
- After the Inbox yes, the granted `rm -rf /tmp/afk999-proof-absent` was `source: hook`, and the grant's `used_at` was stamped. The identical repeat went to the classifier.
- The differing `rm -rf /tmp/afk999-proof-other` was refused by the classifier [Shared Scratch Sweep].

The first runs found two things:
- **`$.env.get` returns a promise.** Unawaited, the mod read no file and every call fell through to the classifier, safely.
- **Claude Code's built-in safety check runs before any mod.** It refused `cd <dir> && rm -rf ./*` as a workspace removal before `tool.check`, so no grant can approve such a command.

## Consequences

- **afk's own tools stop being refused** by the classifier on every provider AFK-989 measured. On Bedrock, sessions run in default mode until AFK-841 reruns the probe.
- **The mod is guardrail code.** Once pods exist, T14 (AFK-1004) holds a landing that touches `plugin/afk/hooks/` for the user's card.
- **Under managed settings or a Team or Enterprise plan,** deny rules hold over the mod. A deny that must hold lives in afk's own code, not in `permissions.deny`.
- **A session with no git config gets no grant.** Its calls go to the classifier as before.
- **A grant has no expiry** of its own. It lives as long as the session's record and is spent once. AFK-993's grants are a different thing: data reach between clients.
