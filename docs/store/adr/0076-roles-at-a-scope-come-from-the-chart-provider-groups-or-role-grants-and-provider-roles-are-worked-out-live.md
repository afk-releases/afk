<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0076 Roles at a scope come from the chart, provider groups or role grants, and provider roles are worked out live" (8b7074cd-0306-4d9e-9f2f-b2fbd114b716); change it there. -->

# 0076 Roles at a scope come from the chart, provider groups or role grants, and provider roles are worked out live

**Status:** accepted, AFK-1037 (part P2 of the multi-user plan, epic AFK-1035), 16 Oct 2026. Builds on [ADR 0075](0075-a-person-is-an-issuer-and-a-subject-read-from-a-verified-id-token.md).

## Decision

**A person holds Admin, Member or Viewer at a scope**: All clients, a client or a product. They may also be a **Production, Policy or Guardrail approver** at one. A role held at a scope reaches everything under it, and at any scope the highest role reaching it wins (`roleAt` in `src/lib/roles.ts`). A role or group comes from one of four sources, and sources only ever add:

| Source | What it gives | Removed by |
|---|---|---|
| **the hub's chart** (`AFK_HUB_ADMINS`) | Admin at All clients | a chart delivery only |
| **this Mac** | its one person: Admin at All clients and every approver group | nothing; a Mac is one person |
| **a provider group** | whatever the *⟨Provider⟩ groups* mapping (`provider_group_mappings`) gives a group or app-role value the person's last sign-in carried | the provider, at the next sign-in; or removing the mapping, at once |
| **a role grant** (`role_grants`) | a role or group at a scope, given in afk by a named person | an Admin of the scope (the row stays, with who removed it and when) |

**Provider roles are worked out live, never stored.** At each sign-in afk keeps the person's groups claim with the token's `iat` (`person_groups`). A token older than the one kept, another of the person's sign-ins still live, writes nothing, so its stale groups never come back over the newer token's (AFK-9128). On every read it works out their provider roles from those groups and the mapping. So a mapping's edit or removal bites at once, and a group the provider takes away bites at the person's next sign-in. `role_grants` holds only afk's own grants.

**Only a role admits.** On a hub, Admin, Member or Viewer anywhere, from any source, is what lets a person past the no-role page (`holdsAnyRole` in the proxy). An approver group alone doesn't. People at All clients shows such a person as "⟨group⟩ · no role". From the `hub` delivery that carried AFK-14304's change at 10:47 UTC on 22 Dec 2026, Guest, held only at a client, lets a person past it too, though it reaches nothing: [Guest: the seat that reaches only what is addressed to it](../architecture/entities/guest-the-seat-that-reaches-only-what-is-addressed-to-it.md).

**Who changes roles.** `/api/people/grants` and `/api/provider-groups` need a person who is Admin of the scope. Mappings are edited only by an Admin at All clients, and only on a hub. A Mac answers 409, since it has nobody to add. A runner, an agent or a test is no person and is refused. Each change is a settings write by person (`setting_writes`, ADR 0075). *Add person…* picks from people who have signed in at least once; there's no invitation by email.

**Where it shows.** People at All clients, a client and a product; Approvers at a client and a product, read-only, linking to the groups card; *⟨Provider⟩ groups* at All clients on a hub; and the user menu's *Your roles*, with when the provider last read them. The provider's name is `AFK_OIDC_PROVIDER_NAME`, or is read from the issuer (Entra, Cognito, Okta, Google, Auth0), else "Provider".

## Why

- **Removing an Admin's mapping must bite at once** (AFK-1022, 16 Oct). Rows rewritten at each sign-in would keep a removed mapping's role until each person signed in again. Live derivation keeps no stale rows to audit away, and the stored groups with their read time still say who held what, as of when.
- **An approver group licenses gates, a role licenses reading.** Keeping them apart is least privilege, and an Admin can see and close the gap.
- **A person is an issuer and a subject.** An email can be reissued, so a pending grant keyed on one is weaker than a guest signing in once through the provider's own invitation.
- **The chart's Admins are the permanent bootstrap** (ADR 0075), so nothing afk does can lock a hub out of its own Settings.

## Consequences

- P3 (AFK-1039) checks what each role reaches on every route, at the scope it touches ([ADR 0077](0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md)).
- P6 (AFK-1041, [ADR 0079](0079-approvals-name-who-may-give-them-approver-groups-checked-at-answer-time-and-approvals-needed-per-group.md)) uses the approver groups at its gates, and adds *Roles from ⟨provider⟩ only* (`roles-provider-only` in `settings`, `providerOnly` on the role world). While it's on, role grants don't count, at once, and every role-grant write is refused; turning it on or off waits for a Guardrail approver other than the asker.
- Every grant, removal and mapping edit is also an Audit row, with the Admin's role and its source as they stood then (ADR 0079).
- `loadRoleWorld()` reads grants, mappings, everyone's groups and the products' clients on each call: what an act that decides on it reads, such as an approval's answer, a held setting's change, a grant or the kill switch's flip. `keptRoleWorld()` is the same world kept until a table it read is written, for at most a minute (`gate-kept.ts`, AFK-3913): what a look reads. The proxy calls it on every request a hub person makes, the root layout on every full page load, and each GET that only shows. A write in the leader drops it before it answers, another process's as its NOTIFY is heard, and a LISTEN that reconnects drops everything kept.
