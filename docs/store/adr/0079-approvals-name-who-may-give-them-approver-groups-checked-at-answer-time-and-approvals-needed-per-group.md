<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0079 Approvals name who may give them: approver groups checked at answer time, and approvals needed per group" (55a9e738-f7ea-46c2-bbee-cf757ca4217e); change it there. -->

# 0079 Approvals name who may give them: approver groups checked at answer time, and approvals needed per group

**Status:** accepted, AFK-1041 (part P6 of the multi-user plan, epic AFK-1035), 17 Oct 2026. Builds on [ADR 0076](0076-roles-at-a-scope-come-from-the-chart-provider-groups-or-role-grants-and-provider-roles-are-worked-out-live.md) (roles and approver groups), [ADR 0077](0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md) (reach) and [ADR 0078](0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md) (addressing). Amends [ADR 0005](0005-the-question-queue-belongs-to-the-session-not-the-browser.md).

## Decision

**Each gate names its approver group** (`card-groups.ts`, `approvals.ts`):

| Gate | Group, at |
|---|---|
| a delivery card (a delivery the Ops policy reserves to people, or a delivery target declared, changed or removed) | Production approvers, the product |
| a declared tool's card whose step is prd (`isProductionStep`: `prd`, `prod`, `production` as a word of the name) | Production approvers, the product |
| Install now | Production approvers, All clients, for the exact commit it installs |
| an Ops policy or Security standard write's card; an Ops policy amendment's Accept | Policy approvers, the product |
| a held setting (below) | Guardrail approvers, the setting's scope, never its asker |
| a repo's loosened guards: a session's `update_repo` switching `public`, `dco` or `lander` off, `auto_push` on, or moving `toolchain` (AFK-2003, `repo-guards.ts`, on its own card slot `mcp__harness__repo_guards`) | Guardrail approvers, the product |
| any other card | whoever may answer the session (ADR 0078): its owner, or anyone who steers while it's unowned |

AFK-1002's overrides, AFK-1006's allow-list edits by a person and AFK-993's hub terms take their groups from this table as they are built. A held guardrail change, a landing's, a session's allow-list change or, from the `hub` delivery that carried AFK-11816's change at 10:29 UTC on 30 Nov 2026, a session's click-op platform declaration, has no group: since AFK-2863 (26 Oct 2026) the Security lead's verdict decides it, and no person answers it ([ADR 0081](0081-guardrail-code-lives-in-files-a-repo-names-and-the-lander-holds-a-change-to-them-for-the-security-leads-verdict.md)). Turning a product's *Hold guardrail changes* off is a held setting, below; AFK-1004's approval switch is gone.

**The check runs when someone presses**, from a fresh read of who holds what: `answerStoredCard` and `settleQuestionAnswer` (through `gateOfCard`), `resolvePermission`, the amendments route, Install now and the held-settings route. A press from outside the group is refused, 403, saying who may: "Only Production approvers at Fixture can answer it: Laurence Hartgill and Sam Okafor." The override route and the live answer route keep ADR 0078's owner check, and record the answer.

**A group nobody holds still gates** (AFK-2912). Its Inbox item reaches the scope's Admins instead, flagged (ADR 0078), so it is seen, and the storing call returns `nobody` saying nobody can answer it yet. An Admin's press is still refused until somebody, them included, holds the group. That refusal says nobody is one yet, or, for a held setting whose asker is the only member, that it needs a second, and then who can fill it on People at the gate's scope (AFK-3935, `emptyGroupRefusal` in `refusal-words.ts`): a reader who is Admin there is told they can make themselves or someone else one, and anyone else is told the scope's Admins by name. The verdict carries `people`, People's place in Settings at the scope, which the amendments route returns and an Amendment in the Inbox links as *Open People*; a Delivery and every other item say it in words.

**Approvals needed.** Each group has a number at All clients, a client or a product, kept in `settings` as `approvals-needed/<scope>/<group>`. The narrowest set level wins, and 1 where nothing sets it.
- A gate goes ahead once that many **different** people in its group have approved. Until then the press answers 202 with the count ("1 of 2 approved · Sam Okafor") and the card stays open.
- The same person twice counts once.
- **One Decline settles a gate**, whatever approvals it already has. Approving needs N; stopping needs one.
- A vote is counted only while its person is still in the group. One exception, on staging's fixture board from the `stg-hub` delivery that carried AFK-11839's change at 00:32 UTC on 30 Nov 2026: `cardVote` admits Proof session's vote on a fixture repo's Pull requests item as a Production approver's on that gate alone (`fixtureGate`, `proofSessionMayVote`), though it is in no group, and the count keeps that vote while the board gives Proof session its reach (`stillCounts`). When a session spends an Accepted stored card (`takeStoredCard`), the approvals are read again, and fewer than needed void it (`approvalsLapsed`).
- Install now's votes are keyed to the release it would promote (`release:<sha>` of the prepared build), so an approval lapses when the ops manager prepares another release. Since AFK-5520 only the ops manager prepares, and Install now's row above stands: it stays a Production approver's press beside the ops manager's promotion. Until AFK-2282, a Mac's Install now keyed them to main, and an approval lapsed when main moved.

**Held settings** (`held-settings.ts`, `held_settings`): a setting that loosens a guardrail is never written by whoever asks for it.
- Lowering a number, and *Roles from ⟨provider⟩ only* on or off, are stored as a held setting. That's an Inbox item (`held`) addressed to the Guardrail approvers at its scope but the asker, reaching them whatever role they hold there.
- Its approval is a gate like any other: refused for the asker, counted, settled by one Decline. Enough approvals write it.
- The asker may withdraw it.
- Raising a number tightens, so it is written at once.

**Roles from ⟨provider⟩ only** (`roles-provider-only` in `settings`) bites at once: while it's on, role grants made in afk don't count (`heldBy` skips them), worked out live like provider roles. The chart's Admins and provider groups are untouched. While it's on, every role-grant write is refused, 409, and People hides *Add person…*.

**Audit** (`audit_decisions`, `audit.ts`, `/audit` at every scope). Every decision a person makes is one row, written as it is made:
- who, and **as what**: the role or approver group they acted as and where it came from (an Entra group, the hub's chart, this Mac, a grant by a named person), as they stood then;
- what, on what (a ref), the scope, and the gate and verdict for a vote;
- for a gate at a product, the signed document and its acceptance stamp (`accepted_at`) it was judged against: the Ops policy, or the document a gate names (`Gate.policy`), as an amendment's Accept or Decline names the Security standard, Quality register or Balance standard it edits, stamped as accepted before the edit (AFK-3019).

It covers gate votes, answers, plain tool permissions, role grants and mapping edits, Approvals needed, and held settings asked, approved, declined and withdrawn. From the `hub` delivery that carried AFK-14295's change at 10:47 UTC on 22 Dec 2026, it also holds a request's rows under the kind `request` (its filing, each refusal by its judge and its closing, `requests/record.ts`): a filing, a refusal and a close a session or afk makes name no person, their Who the session or afk, while a person's close or reopen on the request's page is recorded as that person's decision. A gate's count is read back from its votes here.

Audit is a Member's page beside Spend and Metrics, cut by person, kind and month. Its Export (`?format=csv|json`) gives every decision the page's cut holds, streamed a page of 2,000 at a time (`AUDIT_PAGE`), where the page shows the newest 500 (`AUDIT_SHOWN`, which keeps a month of answers under the 1 MB a page's read may send) and says how many its cut holds past them (AFK-8984). A CSV cell a spreadsheet would read as a formula is quoted as text. Rows start at this landing: earlier acts keep their own records and aren't listed.

**AFK-999's grants** gain *as* (`call_grants.granted_as`) beside *granted by*.

**The Ops policies' "the user"** reads on a hub as the people holding the matching group. The ops manager's briefing says so (`OPS_POLICY_PEOPLE_RULE`): it leaves a policy's wording alone while one person holds every group, and files the rewording as an amendment once a second does.

**The dev server is unchanged.** Its one person holds every group, every number is 1 and read-only (a write is refused, 409), and it has no lock. A press with no person there is its person's.

## Why

- **The count exists so nobody gets a change through alone.** It must never stop one person stopping it, as one "request changes" blocks a merge (AFK-1022).
- **"As what" is captured when the decision is made**, because groups change afterwards. An audit trail starts when its control does (AFK-1022).
- **The policy version is the signed document and its acceptance time.** Its edits are already kept, so a counter would add nothing an auditor can't read (AFK-1022).
- **The lock bites at once,** as a mapping's removal does (ADR 0076): a tightening that waited for each sign-in would leave someone with an afk-made Admin grant in for as long as they stayed signed in (AFK-1022, overriding the design's "at each person's next sign-in").
- **Target changes and prd tools are Production approvers'**, since they change how prd is reached, and AFK-1040 already addressed them there (AFK-1022).

## Consequences

- A delivery card shows who may approve it, the count so far and who gave it, and how the reader's approval is recorded (`ApprovalLines`, `/api/gates?key=`). So do the amendment pane and the Version card's Install now.
- A held setting's Inbox pane follows the delivery card: what it changes and from what, who asked, the count, and Approve, Decline… or Withdraw.
- A live card stored once its viewer walks away (AFK-893) starts a new gate, so votes on the live one don't carry over.
- An approver group still admits nobody to the pages (ADR 0076). A Production approver who is only a Viewer can't press a card the route manifest gives to Members, except a held setting, whose route is anyone's with a role and whose group is the gate.
