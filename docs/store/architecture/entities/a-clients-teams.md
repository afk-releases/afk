<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "A client's teams" (bf7980de-ad85-44bf-a228-61206e5c5304); change it there. -->

# A client's teams

A client keeps a record of the teams outside afk that its work waits on (AFK-14294, part A of the plan of exploration AFK-14150; the Security standard's *A client's teams* row, AFK-14291). A team is a record, never work: no Start, no stages, never on Plan. Each statement below holds from the `hub` delivery that carries AFK-14294's change, and of a checkout at a commit carrying AFK-14294.

## The record

- **`teams`**: a name, unique within its client whatever its case (`idx_teams_client_name`); its holder, the person on the client's side who holds the relationship (`holder_person_id`, a person's id, named from `people` at each read, or nobody); the next conversation's date; `made_for_product_id` and `told_at` for the teams the migration made (below).
- **`team_people`**: the team's people by name and role alone, in the order written. afk never contacts them, so nothing there reaches them.
- **`team_notes`**: how the team works, a note at a time, with who wrote it and when, oldest first (`seq` breaks a tie).
- **`products.team_id`**: the team that runs an unmanaged product (see [Unmanaged products](../unmanaged-products.md)). The record names each product it runs, and the Working agreement of that product, which stays on the product.

The store area is `store/teams.ts` (`makeTeams`), bound in `store/bound/teams.ts`. A write that clashes on a name, or names a product that isn't an unmanaged product of the same client, throws `TeamRefused`; a body the routes can't take throws `BodyRefused` (`team-input.ts`, which reads every write's body); `refusedAnswer` answers either with 400 and its words. A team that runs a product can't be removed until another team runs that product. From the `hub` delivery that carries AFK-14412's change, nor can a team with an open request: `removeTeam` reads its open requests (`openRequestsOfTeam`) in the same transaction and refuses with each one's ref and title, saying to close it, or move the work waiting on it to another team's request, first; where the team runs a product too, the one refusal names both. A removal never closes a request. All three tables are `readable` in `history-grants.sql`: the platform role reads them, and the scoped role doesn't.

## Who reads and who acts

- **Reading** (Laurence's answer 6): anyone with a role at the client, or at any of its products. The gate's `under` admission (`route-manifest.ts`) lets a `read` at a client through for a person whose roles are only at its products, found from the products in their sight and the client of each. It is on the Teams pages, `GET /api/clients/[id]/teams`, `GET /api/teams/[id]`, and on the client's Inbox page and its History read (`UNDER_PAGES`, `/api/inbox/history`), and on nothing else. A test in `route-manifest.test.ts` holds the list.
- **Products as links**: the record names each product a team runs, and its Working agreement, as a link only for a reader whose role reaches the product (`teamFor` in `teams.ts`, `opens`), and otherwise as its name alone, its `id` and `slug` null, since holding a team reaches none of its products.
- **Adding and editing** (answer 2): whoever steers at the client adds a team and names its holder, from the people `holderCandidates` lists: those holding a role at the client or at any of its products, each with the nearest such role ("Member at acme-shop"), never Proof session. A holder named before their first sign-in is part I's.
- **`addressed`** (under T1): the person who holds a team edits its name, people, notes and next conversation's date whatever their role. A rule's `addressed` admits them beside its need, by `holdsTeam` (`scope-of.ts`), read from the store at each call by the team's id in the path; the proxy hands the gate that lookup for a person alone. Naming the holder stays at `steer`, and tying a product and removing a team are an Admin's. Every write route on a team is in `PERSON_ONLY_ROUTES`. In the browser, the `holds` option of `useWrite` draws an `addressed` press for the holder (`addressedWrite` in `write-gate.ts`).
- **A Viewer who holds no team** reads the record with no presses, and its foot reads "You can read this, not change it."

## Routes

| Route | Need |
|---|---|
| `GET /api/clients/[id]/teams` | read, `under`; the Teams page's read on every nudge, remembered once and cut for each reader (`teamsPayload`, `teamsCut`); no notes, no Working agreements |
| `GET /api/clients/[id]/teams/choices` | steer; read as Add a team, Who holds it or Tie a product opens: `candidates`, and `unmanaged` to an Admin alone |
| `POST /api/clients/[id]/teams` | steer; products only from an Admin |
| `GET /api/teams/[id]` | read, `under`; remembered once and cut for each reader (`recordPayload`, `recordCut`): says `edits`, `holds`, `steers`, `admin`, and carries a page of `TEAM_NOTES_SHOWN` notes, the newest or those before the note `?before=<note id>` names (sought on `(at, seq)`), with `notesOlder`, how many are older than the page |
| `PATCH /api/teams/[id]` | steer, `addressed` |
| `POST /api/teams/[id]/notes` | steer, `addressed` |
| `PUT /api/teams/[id]/holder` | steer |
| `POST /api/teams/[id]/products` | admin |
| `DELETE /api/teams/[id]` | admin |

## Pages

- `/c/<client>/teams` (`TeamsView`): a row per team, who holds it, their people, what it runs and the next conversation, as a table that stacks below its floors; *Add a team* for whoever steers. `/c/<client>/teams/<team id>` (`TeamRecord`): who holds it, their people, how they work, what it runs, and the next conversation, with its dialogs in `TeamDialogs.tsx`, each sending through `useTeamWrite`. Show older reads the page before the oldest note shown and keeps it above the newest page that each read and write answers (`useOlderNotes`), focusing the first note it drew. The dialogs read their choices as they open (`useChoices`), saying while they wait and why a read failed; Tie a product says when the client has no other unmanaged product to tie, and offers no press. The requests, the Inbox item and the conversations the design draws are later parts'. Drawn in [Teams: the team record, its conversations, and where it sits](design:9901a8d7-d59f-434a-adf8-54cfb17c3de9@5).
- `teams` is a `SidebarPage` that exists at a client alone (`pageAtScope`), after Docs in the second group of the sidebar and in More. At a product, `/p/<product>/teams` draws `TeamsNotAtScope` (`NotAtScope.tsx`: "Teams belong to a client. <product> is <client>'s."), and `/teams` at All lists the clients.

## A person with a role only at a client's products

UX manager AFK-14301's calls:
- **The switcher** offers the client as a row to pick (`readsUnder` in `sight.ts`), where it used to only head their products.
- **At the client** (`useOnlyAtProducts`, `useNavPlace`, `UNDER_CLIENT_PAGES` in `scope.ts`) the sidebar holds Inbox and Teams alone; the tab bar on a phone holds Inbox, Plan and More, and More holds Teams.
- **A client page they reach anyway** draws `RefusedPage` with the words of `underLine`: "⟨Page⟩ is for anyone with a role at ⟨client⟩, and you hold a role only at its products." (or "a Member or an Admin of", "an Admin of" for a page needing more than reading), then "At ⟨client⟩ you can open:" Inbox and Teams.
- **The client's Inbox** is scoped to the products they hold (`clientScope` in `scope-server.ts` cuts the products of the scope for them), and lists none of the client's own items (`itemShows`), as `inbox-address.test.ts` holds.

## Teams made for unmanaged products

The step `20261217120154_teams.sql` gave each unmanaged product already made a team of its own name with no holder, marked `made_for_product_id`. A clock (`teamsMadeClock` in `teams.ts`, hourly, its first tick a minute after it starts) runs `tellTeamsMade`, which gives a team to any unmanaged product a release before made meanwhile (`fillUnmanagedTeams`), claims every such team not yet told by stamping `told_at` before any send (`claimTeamsToTell`), and pushes the Admins of each client once (`notifyTeamsMade`, push kind `teams_made`), so a crash or a second boot never tells twice.
