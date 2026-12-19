<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The four nouns, and what hangs off them" (aa43f1af-fc09-4a98-ab6a-c0c8cc488c97); change it there. -->

# The four nouns, and what hangs off them

## Four nouns

A **client** owns **products**. A **product** is a codebase and its unfinished
intent: a workspace of repos, a flat list of todos (each in its filing
place, see **The filing place of a todo**), its own canonical documents, and the
environments its repos declare. A **todo** is a product's unit of unfinished
intent, and the only unit a session is started on. An **epic** groups todos
under one piece of intent (AFK-205,
[ADR 0025](../../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)) — see **The epic a todo
is in**, below.

Nothing else is a work item, and an epic is not one either: it has no filing
place and no state, and it closes nothing. An epic is not started: its pane readies its
*members*, and the ready sweep starts those (see **The epic a todo is in**).
No session runs on an epic (its chat, AFK-258, went in AFK-661).

Seven things hang off those nouns:

- **Repos.** A product holds one or more; each is a git checkout in a
  directory inside the product's workspace container, named for the layer it
  is. A product is a container of them at every count, including one — which
  is why its last repo in use cannot be archived.

  The one exception is birth (AFK-17). `create_product` (and
  `POST /api/products`) takes `repos`, the list it starts with. Left out, the
  product gets one empty repo named after it. `[]` gives a product with none,
  for one made to hold repos that already stand elsewhere. Until `add_repo`
  gives it one, the briefing says "Repos: none yet" and the product list
  shows the *no repos yet* alarm. The rows are written before any clone, so a
  clone that fails leaves that repo reading uncloned. Adding it again by name
  retries the clone, where a repo that has its checkout is refused as taken.

  A repo is **archived, never deleted** (AFK-147): `archived_at` is set, and
  the row, its remote, its checkout on disk and its name all stay. The store
  splits a product at read time into `repos` (in use) and `archivedRepos`, so
  every reader of `repos` — the briefing, the staleness meter, the push
  readout — leaves an archived repo out without knowing archiving exists. The one reader
  that still looks at an archived repo is the reference index, and only when
  it has a checkout, so the commits that name a todo stay on it.

  A repo can be **moved** to another product, under any client, and
  **renamed** (AFK-18: `move_repo` and `rename_repo`; the Overview row's
  Move to… and Rename… went with TODO-73). Both go through `relocateRepo` in
  `product-workspace.ts`. Because a repo's path is derived from its product's
  slug and its name, the checkout moves with the row, followed by
  `git worktree repair`. A repo with no checkout moves as a row alone. The
  repo's bare repo on afk's remote moves too (AFK-4000, `moveBare` in
  `git-remote.ts`), after the checkout, so main and every `s/` branch answer
  at the new address and the old address answers 404: a clone holding it
  re-points `origin` with `git remote set-url`. A bare move that fails puts
  the checkout and the row back. A move is refused in any of these cases:
  - another session is live on the source product, since its worktrees link
    into the checkout (the calling session is exempt)
  - the destination directory exists
  - a bare repo already stands at the new address on afk's remote
  - the name is taken in the target
  - the source would be left with no repo in use
  - the repo is archived

  Its remote, gate and codebase-pass stamp travel on the row.
  Its product's todos and documents stay where they are. Registering a
  checkout that is already on disk is `add_repo`, which skips the clone when
  `.git` exists, and a remote is changed with `update_repo`, which makes it
  the checkout's `origin` too (AFK-1208). The remote is where the lander
  pushes main, so a session's set, move or clear of it, and `add_repo`'s
  clone url, waits on the user's delivery card (a `remote` proposal,
  Production approvers') and writes neither the row nor `origin` until they
  accept (AFK-1308). A repo born with no URL gets an
  empty root commit on `main`, authored by afk, so afk's remote and the
  lander have a main to serve and land onto; an unborn `main` left by an
  older `git init` gets one when `add_repo` registers that checkout. afk's
  remote serves a checkout whose `main` is unborn rather than answering 500.
- **Environments.** A repo's `.afk/environment.yaml` declares the product's
  environments, deployed in the cell that serves its client
  ([Environments, deliveries, declared tools and runs](environments-deliveries-declared-tools-and-runs.md)).
- **Documents.** A document hangs off exactly one of five owners — a client, a
  product, a todo, an epic (AFK-206), or a session (a client's or a
  product's, AFK-156; since AFK-234 its drafts, and since AFK-100 its records
  too) — because an artefact lives once, at the altitude of its natural
  scope. Not a choice the schema leaves open: exactly
  one owner is what the row means. A standing role can further own one —
  `documents.role_job`, set beside `product_id` rather than
  joining that exclusive set (AFK-372's *Documents a role owns*, AFK-374,
  [ADR 0043](../../adr/0043-a-role-owns-its-documents-off-the-tree.md)) — excluded from the
  owning tree's listing and writable only by a session doing that role's job
  on that product; reads reach it from anywhere, same as any other
  document. On an unmanaged product the ops manager's signed document is its
  **Working agreement** instead (AFK-2654, `signedDocTitle`), signed the same
  way. The ops manager's **Ops policy** also carries
  `documents.accepted_at`, the time the user accepted the body that stands.
  It is stamped by the card a write in a turn the user started parks on, or
  by Accept on a pending amendment in the Inbox, on every product (AFK-687). The security lead's
  **Security standard** carries it the same way (AFK-992, `SIGNED_ROLE_DOCS`): a change in a turn the
  user started parks on their card, its first draft is an Inbox item on a trust todo of its own
  whoever is present (AFK-3547), and a change while they are absent is an
  amendment in the Inbox, drafted by the security lead's own `file_trust` (AFK-1004,
  `policy_amendments.document_role`). The Delivery lead's **Balance standard** carries it too
  (AFK-1189): a change in a turn the user started parks on their card, its first draft is an Inbox
  item whoever is there (AFK-3547), and until one is accepted the role's tools refuse to order or ask. A change while they
  are absent is an amendment in the Inbox, drafted by the Delivery lead's own `file_trust`
  (AFK-2421, `document_role` `delivery_lead`). The architect's **Architecture** carries it too
  (AFK-2427, `ARCHITECTURE_TITLE`): the product's shape in three C4 views, found by its role so a
  tree document of the same title is another document. Its first write is the baseline, a first
  draft in the Inbox (AFK-3547); until one is accepted the role gates nothing, and a change while the user is
  absent is an amendment drafted by the architect's own `file_trust` (`document_role` `architect`).
  The tech lead's **Quality register** carries it too (AFK-1743,
  `QUALITY_REGISTER_TITLE`): one row per quality, with its target, what holds it at landing, what
  reads it in production and its owner, and a write in a turn the user started parks on their card. A change while they are absent is an amendment in the Inbox, drafted by the tech lead's own `file_trust` (AFK-2051, `document_role` `tech_lead`; `tools/signed-amendments.ts` serves the Security lead's and the Delivery lead's too, each seat wired to its own document alone). It is the one
  signed document with a second writer. While the product's tech lead is off, any session on that
  product (a Do or an exploration) may write it (`registerOpen` in `tools/docs-signed.ts`): a change in
  a turn the user started still only through their card, and its first draft as an Inbox item on a
  trust todo of its own, whoever is present (AFK-3547). A `create_doc` titled *Quality register* in the product's tree lands among the
  tech lead's documents, and only once per product. Every write to it keeps the register's shape (AFK-3674, `register-shape.ts`): an opening within 600 characters, one table of six columns, or of four (#, Quality, Target, Owner) once split from the tech lead's Quality reference (AFK-7225), the `targets:` line and one pointer line, nothing else, each cell within 200 characters and every `targets:` part one the two readings parse. It is checked in `amendments.ts` at drafting and again at Accept (`writeOf`, and a first draft at filing and redraft), and in `parkPolicyWrite` before a card is raised, where a rename onto the title is held as a register with nothing before it. A write may leave a breach that stood before it, never add one or grow one. The other signed documents stay their role's
  alone, whether or not it is on. It is null on every other
  document ([ADR 0046](../../adr/0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md)). Its one
  ` ```ops-schedule ` fenced block holds the numbers the ops manager's scheduled
  wakes read (AFK-440, `ops-schedule.ts`; a `deliver:` line's meaning is in `delivery/delivery-lines.ts`, which the gate in `delivery/gate.ts` applies, and the promotion windows' in `delivery/window.ts`, all three guardrail files (`delivery-lines.ts` since AFK-11079, the other two since AFK-2036)): soak (a default duration, and since AFK-5515 a place's own `soak: <target> <floor>, rounds N, load N, restarts N with <tool>`, to which the `hub` delivery that carried AFK-12235's change at 20:00 UTC on 30 Nov 2026 added `again 0` or `again 1`, how often afk soaks a crossed candidate again (once where the line says neither), judged in `delivery/soak.ts`, and to which the `hub` delivery that carried AFK-12236's change at 03:04 UTC on 1 Dec 2026 added `maintenance <Day> <HH:MM> <N>h`, the place's weekly windows in UTC, set aside in `delivery/soak-windows.ts`), promotion windows, expiry lead,
  rehearsal cadence, the stg and prod `/health` URLs, and the probes
  of each delivery target (`probe:`, AFK-1753: a URL's GET, or since AFK-4639 a
  HEAD or GET with the status it should answer, a gRPC health check or a TCP connect), timed into `place_readings`
  for the measured `targets` gate, and the places the product serves people
  from (`serves:`, AFK-2876: a target a `deliver:` line names, `prd` where the
  block names `prod_health`, beside any `deliver:` lines (AFK-9224), or `board`; or
  `serves: none`), which Releases marks *Serves people* and the ops manager's
  operations pass judges (AFK-2878: is each up, is it failing, does an alert
  reach afk; stamped on `products` as `last_operations_pass_at` and
  `last_operations_pass_places`, on `operations_pass_interval_days`, 28 by
  default). It is read only while
  the policy is accepted, so the same card gates it. What the wakes remember sits
  in `ops_wakes` (one row per wake and subject; kind `serves` stamps the one wake
  asking a policy with no `serves:` line for its places), `ops_stg_seen` and `rehearsals`.
  The expiry register, `expiries` (the limits register until AFK-1139,
  migration 83), is each product's ops manager's to fill: one row per thing
  that lapses on a date (service, what lapses, `expires_at`, an optional
  `lead_days`), with a null `expires_at` meaning the date is owed. A quota is
  not an entry; it is a fact for the product's documents. `set_expiry` writes
  a row, `read_expiries` reads them with each one's wake date and any entry on
  another of the client's products lapsing the same day (`pairedWith`), and
  `remove_expiry` deletes one by its id once what it tracks is gone, with a
  required why that its result carries (AFK-1087). The other rows keep their
  ids, which docs cite. `products.expiry_review_owed_at` marks the one review
  wake migration 83 owed each product whose register held entries. Each
  product's weekly spend ceiling is its own row in `spend_ceilings`: the cap
  the user sets on the product's Settings, the rolling-week reading, the
  ticks it held work back (`fired_count`), its baseline, and the `over` flag
  the ceiling-reached wake fires once on. Who wrote a document is a separate fact
  (AFK-233): `documents.creator_session_id`, unbound as a todo's is, and a
  `document_edits` row (`edit` or `move`) for each later write a session makes.
  The per-session doc tools record both; the store-wide HTTP surface and the
  app record nothing, so a null writer means a human or nobody recorded.
  Every write, whoever makes it, also leaves a version of the document in
  `document_versions` (AFK-1969), under the owner it had at that write, and a
  deleted document's versions stay until an Admin purges them (AFK-6802): see
  [Document versions](../postgres-store/document-versions.md).
- **Assets.** Bytes a piece of prose points at — a screenshot a session
  attached to a todo with `add_asset`, a picture it put into a document — owned by exactly one
  todo or one document, the same exclusive-owner shape, and cascading from it.
  An asset is not addressed directly: it exists because some markdown carries
  `![name](asset:<id>)`, and it is that reference, in that prose, that gives
  it a place. See **Assets are not attachments**, below. A demo journey's
  recorded clip is deliberately *not* an asset: it is a file under
  `AFK_HOME/clips/<deck id>/`, named by its slide (`demo_slides.clip_*`), served
  with Range and deleted by a retention sweep ([ADR 0050](../../adr/0050-a-demo-clip-is-a-file-under-afk-home-and-the-slide-names-it.md), AFK-518).
- **Sessions.** A session attaches at exactly one of a client, a product or a
  todo (`SESSION_ALTITUDES`), and the
  attachment decides its working directory, its tools and its skills. A todo
  session also carries a **mode**, which is the job it was started for, and
  that is always `do`; a row of a retired job (`chat`, or one of the line's
  four) keeps its mode and reads as history only (AFK-661). The
  `sessions.altitude` CHECK still admits `epic`, which migration 25 widened it
  for when an epic held a chat (AFK-258); AFK-661 retired that, and no row
  ever had it.

  A client or product session is an **exploration** (AFK-148): started from a
  prompt rather than from a todo, in no Roadmap row of its own, and listed on the global
  **Explorations** screen — one flat list of every product's and every
  client's, newest first, each row naming where it belongs (AFK-323,
  [ADR 0040](../../adr/0040-explorations-are-one-global-screen-and-the-per-place-tabs-are-gone.md)). It was listed under
  its own page's Explorations tab until then; those tabs are gone, and a
  product's explorations are read by filtering that screen to it. It carries
  no mode, except for every job above `explore`: the codebase pass
  a product's Tech lead page starts where `tech_lead` is off is marked
  `architecture` on its row, the UX pass its UX manager page starts where
  `ux_manager` is off is marked `ux` (AFK-393; both on Overview until
  AFK-832), and a
  standing role (AFK-336) is marked with its own job name —
  `product_manager`, `ux_manager`, `tech_lead`, `ops_manager`, `security_lead`, `delivery_lead` or `architect`, all at
  product altitude — which is
  what lets a revived one resolve its model on its own rung rather than on
  Explore's (AFK-149). A standing role's session is kept off the Explorations
  screen and lives on its role's page, `/p/<product>/<manager>` (AFK-701,
  AFK-832). One thing is stored on its row for it: its **ref**,
  minted at birth from its todos' counter (AFK-174, see **Refs** below). It
  wears no pill. The label it once carried (AFK-185) became its epic's when
  migration 19 (AFK-209) made an epic of every exploration that grouped
  something, and `sessions.label` was dropped. Its title is
  the name it gives itself with `set_title` once it knows what it is, born as
  its prompt's opening — except a codebase pass, the one session the
  platform names, which is born `Codebase pass · 16 Sep 2026` because its
  prompt is the pass card's own and would name every pass alike (a UX
  pass likewise, `UX pass · 24 Sep 2026`). It does not end
  itself: since AFK-265 it holds no `end_session` at all, and the platform
  ends it ten minutes after a rest verdict of `finished` — a message revives it
  ([ADR 0033](../../adr/0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md), reversing
  [ADR 0021](../../adr/0021-an-exploration-names-itself-and-ends-itself.md)). What it came
  to is read off the rows it wrote — `creator_session_id` on the todos it filed and
  on the products it created, the second backfilled from stored transcripts.
  The epics it created (`epics.creator_session_id`) are read the same way, and
  listed first in its yield. A plan or a design it draws across todos stays on
  it, on `documents.session_id` and `designs.session_id`
  ([ADR 0089](../../adr/0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md), AFK-1315): an epic
  owns no documents or designs. From AFK-206 to AFK-1315 a plan lived on the
  epic that grouped the todos ([ADR 0025](../../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)),
  and migration 160 moved every one back onto the epic's creator session as a
  plan. What a session keeps is one of three things, told apart by
  `documents.plan` and `documents.record`
  ([ADR 0038](../../adr/0038-a-session-keeps-records-as-well-as-drafts.md)): its **drafts**
  (AFK-234), proposals still being worked out, asked for with `draft: true` on
  its own `create_doc`; its **plans**, drafts it made its plan with `make_plan`
  when the user said to file, which every Do on a todo it filed is briefed with
  by id; and its **records** (AFK-100), accounts of the pass itself — a
  codebase review — asked for with `record: true`, finished when written
  and moving nowhere. A design it keeps is a draft or a plan (`designs.plan`). `move_doc` with `session_id` puts a finished document back on the
  pass that wrote it. Every document it wrote, edited or moved, wherever it
  lives, is read off `documents.creator_session_id` and `document_edits`
  (AFK-233) into its details pane.

  It is **not on Activity**. It was, in an Explore column, from AFK-151 until
  AFK-216 took it off: the board is the todos a human put in flight
  ([ADR 0026](../../adr/0026-activity-is-the-todos-in-flight-and-done-holds-a-card-six-hours.md)).
- **Spend rows.** What each thing that cost money cost (AFK-315): one row per
  session turn, per classifier call, per eval run. Claude's spend and nothing
  else: AFK-925 took out AFK-347's GitHub Actions, OVH and subscription rows.
  A turn's row hangs off its session; everything else hangs off a product or a
  todo, or off nothing. See **The spend ledger**, below.
- **Relationships.** What one product gives another of the same client
  (AFK-2428, `product_relationships`): a provider and a consumer, a kind
  (`api`, `data`, `hosting`, `access` or `other`), what crosses in a line,
  its contract (a repo path or URL), its evidence (path globs in the
  provider's repos), the roles consulted on it (the architect always, the
  ops manager on hosting, the Security lead on access and data, and any it
  names), the product whose architect recorded it, and who accepted it and
  when. One row per provider, consumer and kind. It is written only by an
  accepted Architecture change, which carries it as a relationship write
  beside its text (`policy_amendments.relationship_writes`), and removed the
  same way. A session reads one only where its reach reads both products
  (`read_relationships`). Before a change to one, or to its evidence, goes
  on, the roles on the other product are consulted (AFK-2429,
  `consultations` and `consultation_asks`): each asked role's agree or
  object and its words, bound to the Architecture change it was filed with,
  or recorded against a touching change's todo and branch. See [The architect](../the-architect.md).

Auto-mode entries, the classifier's rules per client and product (AFK-163,
[ADR 0016](../../adr/0016-trust-reaches-the-classifier-at-spawn-and-a-sessions-change-to-it-waits-on-a-card.md)), hang off nothing any
more: no session runs in auto mode, and AFK-1010 retired their code and
dropped the `auto_mode_entries` table. Its migration first kept each
owner's entries as a record document in that product's own tree, folder
`records`.

```mermaid
erDiagram
    CLIENT ||--o{ PRODUCT : owns
    PRODUCT ||--o{ REPO : "a checkout each"
    REPO ||--o{ ENVIRONMENT : "declares"
    PRODUCT ||--o{ TODO : "ranked, flat"
    TODO }o--o{ TODO : "needs done first"
    PRODUCT ||--o{ EPIC : "homes, mints its ref"
    EPIC |o--o{ TODO : "member, any product"

    CLIENT ||--o{ DOCUMENT : "its own tree"
    PRODUCT ||--o{ DOCUMENT : "canonical"
    TODO ||--o{ DOCUMENT : "attachments"
    EPIC ||--o{ DOCUMENT : "its plan and designs"
    SESSION ||--o{ EPIC : "created (provenance)"

    TODO ||--o{ ASSET : "its prose points at"
    DOCUMENT ||--o{ ASSET : "its prose points at"

    CLIENT ||--o{ DESIGN : "owns, as a document"
    PRODUCT ||--o{ DESIGN : "owns, as a document"
    TODO ||--o{ DESIGN : "owns, as a document"
    EPIC ||--o{ DESIGN : "owns, as a document"
    SESSION ||--o{ DESIGN : "drafts"

    CLIENT ||--o{ SESSION : "attaches"
    PRODUCT ||--o{ SESSION : "attaches"
    TODO ||--o{ SESSION : "attaches"

    SESSION ||--o{ SPEND : "a row per turn"
    PRODUCT ||--o{ SPEND : "off-session rows"
    TODO ||--o{ SPEND : "off-session rows"

    PRODUCT ||--o{ RELATIONSHIP : "gives, as provider"
    PRODUCT ||--o{ RELATIONSHIP : "uses, as consumer"
```
