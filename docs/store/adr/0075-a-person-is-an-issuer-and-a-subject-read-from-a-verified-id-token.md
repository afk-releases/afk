<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0075 A person is an issuer and a subject, read from a verified ID token" (b08af19f-2426-4680-a842-a8b9112d7bc9); change it there. -->

# 0075 A person is an issuer and a subject, read from a verified ID token

**Status:** accepted, AFK-1036 (part P1 of the multi-user plan, epic AFK-1035), 16 Oct 2026.

## Decision

**A person is a row of afk's own**: `people` (id, display name, email, first seen, last seen). A person is found by a **sign-in identity**, an issuer and a subject, unique across afk (`person_identities`). Never by a name or an email, which a provider can rename or reissue. A person may hold several identities: `linkIdentity` adds one, and refuses one that is already someone else's.

**A link code joins a hub sign-in to a person afk already knows** (AFK-1937, for AFK-815's cutover). Nothing mints one now. A Mac's person used to mint one in the user menu (*Link a hub sign-in*, `POST /api/people/link-codes`), over the tailnet only, and that mint went with the Mac's shape (AFK-2282). A hub only redeems a code minted before then, which rode across inside the restored board. `person_link_codes` keeps only each code's sha-256 hash, for seven days from its mint. On a hub, `GET /link?code=…` through the door, at an identity's first sign-in, links that verified issuer and subject to the code's person instead of making a new one (`signInOnHub` with the code, from `linkCodeOf` in `proxy.ts`). So nothing types an `oid`. Only an identity the chart's `admins` name may redeem a code. An unknown, spent or expired code refuses the request, and no person is made. An identity that is already someone's signs in as it was, and `/link` says the code went unused: moving an identity between people is a merge, which afk doesn't do. **While any person holds an unspent, unexpired code, a chart Admin's first sign-in is held at `/link`** (AFK-3294): `signInOnHub` makes no person and throws `LinkWaiting`, so a stray tab or bookmark reaching the hub first can't make a person the link then can't join. The gate passes `/link` and its assets to it as nobody, with the bare layout. It sends any other page there and refuses the API, git and the side port. `/link` with no code asks for it, and its form loads `/link?code=…`, which redeems it. The minute-long held sign-in doesn't skip this: a chart Admin carrying a code, or signing in while one waits, is checked again even when cached. Each hold is a settings write, *sign-in held for a link code*, with its issuer and subject, at most once a minute per identity. Once the code is spent or expired, and for anyone the chart doesn't name, sign-in is as it was. The link is a settings write. `person_link_codes` is withheld from both history roles. The Ops policy fences redeeming from sessions (AFK-1956).

| Where | Issuer | Subject |
|---|---|---|
| a hub | the identity provider's issuer, exactly as the ID token's `iss` | the configured subject claim: `oid` for Entra (its `sub` differs per app), `sub` elsewhere |
| a Mac, through the tailnet or `AFK_USER` | `tailnet` | the login |
| a Mac with neither | `mac` | the macOS account |

**On a hub, afk's server reads the person from the ID token itself.** The door forwards the provider's ID token in `x-afk-id-token`. `verifyIdToken` (`src/lib/id-token.ts`) checks it against the issuer's own keys (its JWKS, held ten minutes and fetched again early for a key id it lacks; past the ten minutes a look answers with the held keys only while one fetch, behind it and outside its request note, reads them again inside that fetch's 5 s timeout, and once that fetch fails or outlives it the next look fetches and waits, so no key is trusted longer than ten minutes and one fetch, AFK-7934), and checks the issuer, the audience (the door's client id) and the token's lifetime. RS, PS and ES algorithms are accepted; `none`, and a key whose family doesn't match, are not. No dependency: Node's `crypto` verifies a JWK. A name in a header is never read. Which claims are read is configuration, from the chart (`identityProvider.*`, as `AFK_OIDC_*`):

- the subject (default `sub`), a display name (`name`), an email or sign-in name (`preferred_username`, then `email`);
- the groups (default `groups`; Entra's app roles are `roles`, Cognito's `cognito:groups`). A groups claim may arrive as a JSON array, a JSON array in a string, or a delimited string (IAM Identity Center through a Cognito bridge, AFK-1032), and `auto` reads all three. A claim that doesn't parse is no groups, never a refused sign-in. Each sign-in keeps the groups with the token's `iat` (`person_groups`), and roles are worked out from them ([ADR 0076](0076-roles-at-a-scope-come-from-the-chart-provider-groups-or-role-grants-and-provider-roles-are-worked-out-live.md)).

A first sign-in makes the person; a later one refreshes their name and email from the token and stamps them seen (`signInPerson`, held a minute per identity so a page's requests don't each write). Since AFK-2341 a sign-in that changes neither name nor email takes no transaction: it reads the person, then stamps `last_seen_at` in one quiet statement that evicts no cached read. So every read of `people` names its columns without `last_seen_at`, and only `peopleLastSeen`, which the People card reads, reads it. Requests that find a hold lapsed together share one refresh (`macPerson`, `signInOnHub`).

**A person is `person:<id>`** in `x-afk-person`, which the proxy sets for every request a person makes ([ADR 0055](0055-one-sign-in-gate-decides-who-every-request-is.md)). **Every act a person does records their id and their name then** (`actorFrom(req)`, an `Actor`), in a column beside whatever recorded the act before, which is kept so older rows still read:

| Act | Where it is recorded |
|---|---|
| a stored card or question slide answered | `deferred_questions.person_id`, `person_name` |
| a call grant from a yes, until AFK-1010 retired grants | `call_grants.person_id`, `person_name` |
| a live card answered | `answerer` on the card's settled row, so the `grill` event carries it |
| a permission decided | `byPerson` on `permission_resolved` |
| a slide answered on the stage | `demo_slides.answered_by_person_*`, and `byPerson` on `slide_answered` |
| a todo closed, its ask declined, closed by paste or check-gated close | `todos.closed_by_person_*` (cleared on reopen) |
| an ask handed back | `todos.handed_back_by_person_*` |
| a todo filed by hand | `todos.creator_person_*` (`creator` stays `human`) |
| a session ended by hand | `byPerson` on `session_ended` (`by` stays `you`) |
| an origin's answer overridden | `byPerson` on `answer_overridden` |
| an amendment accepted or declined, and the policy it accepted | `policy_amendments.answered_by_person_*`, `documents.accepted_by_person_*` |
| a design share made or revoked | `design_shares.created_by_person_*`, `revoked_by_person_*` |
| an artefact's version sent for review, by link or print, and its link revoked (AFK-14486, from the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026) | `artefact_reviews.person_*`, `artefact_shares.created_by_person_*`, `revoked_by_person_*` |
| an artefact's version published to Confluence, or refused (AFK-14487, from the `hub` delivery that carried AFK-14487's change at 10:47 UTC on 22 Dec 2026) | `artefact_publishes.person_*` |
| an edit made in Confluence taken in or turned down (AFK-14492, from the `hub` delivery that carried AFK-14492's change at 10:47 UTC on 22 Dec 2026) | `artefact_publishes.decided_by_*`, and the version a take writes, `document_versions.person_*` |
| Merge first on a page someone made by hand (AFK-14937, from the `hub` delivery that carried AFK-14937's change at 00:48 UTC on 24 Dec 2026) | `artefact_page_reads.person_id`, `person_name`; a Replace is a publish, `artefact_publishes.person_*` |
| a reach grant given or revoked | `reach_grants.given_by_person_id`, `revoked_by_person_id` |
| Install now | the `hub` delivery's judgement, "on <name>'s Install now" (ADR 0085); until AFK-2282, a Mac's release run log's header (`<id>/<name>`) |
| a settings write | a row of `setting_writes`: who, the scope (`all`, `client:<id>`, `product:<id>`), what, and the value, never a secret's |

`todoPeople(id)` reads a todo's four.

**A Mac stays one person**, made at boot from `configuredUser()` (`macPerson`). The tailnet's sign-in and loopback are both that person. However the Mac names it — the tailnet was down at one boot, say — it is the same person: an identity met first on a Mac whose person already exists is linked to them.

**On a hub, the door admits whoever the provider signs in** ([ADR 0068](0068-a-hubs-front-door-decides-who-people-and-machines-are-and-afks-server-trusts-its-headers.md), amended): who may sign in at all is the provider's own assignment (Entra's *Assignment required*, Okta's app assignment), and what they reach is afk's roles. A signed-in person with no role sees **the no-role page** (`/no-role`) whatever they asked for: who they are signed in as, that they have no role on this AFK, which Admin to ask, and Sign out. Its API answers 403. **The hub's bootstrap Admins** are the chart's `admins`, each an issuer (default the hub's provider's) and a subject, Admin at All clients. They are the hub's first Admins, since mapping groups to roles is an Admin's. Since AFK-1037 a person also holds roles from provider groups and from role grants ([ADR 0076](0076-roles-at-a-scope-come-from-the-chart-provider-groups-or-role-grants-and-provider-roles-are-worked-out-live.md)); the chart's Admins stay, and nothing in afk removes them.

**Each person has a colour**, one of eight Mocha accents that carry no state (`--person-*` in `globals.css`), picked by FNV-1a over their id (`person-colour.ts`), so it is the same on every screen and device. `PersonAvatar` draws their initials on it, with a green dot for here now. Its first uses are the user menu, the sidebar foot, the phone's You row and sheet, the no-role page, and who made each live design share.

## Why

- **An issuer and a subject is the only thing a provider promises not to change.** A sign-in name is renamed, an email is reissued to someone else. Pairing the subject with its issuer means two providers' subjects never collide.
- **The server verifies the token rather than trusting the door's header.** The door's own JWT check stays, but the server no longer depends on a header set from the token: a request that reaches it with a forged name changes nothing, and the server can read claims the door doesn't forward (groups). The NetworkPolicy still keeps everything but the door out.
- **A neutral door.** The `people` allow-list keyed on Entra's `oid` and `tid` fitted one provider. Keeping who-may-enter in the provider, and what-they-reach in afk's roles, lets the same chart serve Entra, Okta or Cognito (AFK-1032 registers each).
- **Bootstrap Admins, not everyone.** Dev Squad's hub's Entra app has no assignment and afk-terraform can't assign anyone, so once the allow-list retired every account in the tenant would reach afk. AFK-1022 settled that the chart's `admins` are the bootstrap, and everyone else waits on the no-role page.
- **New columns beside the old.** Every reader of `closed_by = 'user'`, `by: "you"` and the rest keeps working. P5 (AFK-1040, [ADR 0078](0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md)) made History and the transcript name the person where one is recorded, and gave a role's replace its own `by: "replaced"`. The person id is the record P6's Audit reads.

## Consequences

- The Mac's single-user behaviour is unchanged: the same name and sign-in line in the user menu, loopback trusted, no Sign out.
- On a hub, `AFK_OIDC_ISSUER`, `AFK_OIDC_CLIENT_ID` and `AFK_OIDC_JWKS_URI` must be set, or nobody signs in on the people route. The server needs egress to the JWKS URI (its NetworkPolicy fences ingress only).
- `scripts/test-issuer.mts` is a test provider: it serves a JWKS and mints ID tokens for fixture people, so a server under `AFK_HUB=1` can be driven by a request playing the door.
- Roles, what each role reaches, who said what, the Inbox per person and approvals are AFK-1037 to AFK-1041, built on this.
