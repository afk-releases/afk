<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Document scope and reach" (9685833c-2042-4d07-ba96-e63fdcbe5605); change it there. -->

# Document scope and reach

**Reads and writes both reach every altitude of what the session's reach covers — with one exception.**

Reach is [ADR 0074](../adr/0074-a-session-reaches-its-own-clients-products-unless-kept-apart-and-another-clients-only-by-a-grant.md)'s (AFK-993):
- a session's own product and client;
- its client's other products, unless the client keeps them apart;
- another client's documents only by that client's grant. A document grant opens one document; a whole-product grant opens the product's tree and its todos' attachments, and writes there only if it says *and edit*.

afk's own sessions read every document under the shared hub's terms, each read of another client's logged where that client sees it, and write only what an afk session wrote. `search_docs`' `everywhere` returns only what the session reaches.

Within that reach the rule is symmetric on purpose. A session may read, rewrite, move or delete any document it reaches, at any altitude. Nothing refuses an altitude.

The exception is a document a standing role owns ([ADR 0043](../adr/0043-a-role-owns-its-documents-off-the-tree.md),
AFK-372's *Documents a role owns*): reads still reach it from anywhere, but a
write is refused unless the calling session is doing that role's job, on the
product the document is on. See **A role's own documents**, below,
for the shape of it; everything else on this page describes the five
altitudes nothing refuses.

What places a document is therefore not a permission check. It is the
**default** — a `create_doc` that names no owner lands where this session's
work naturally belongs — and the **doctrine**: *an artefact lives once, at the
altitude of its natural scope.*

## The five altitudes

| Owner | What lives there |
| --- | --- |
| A **client**'s own tree | What is true of the engagement, across its products |
| A **product**'s tree | Canonical for that codebase — what is written there is safe to believe |
| A **todo**'s attachments | What one pass settled about one piece of intent |
| A **session**'s own documents | Three kinds, told apart by `documents.plan` and `documents.record` ([ADR 0038](../adr/0038-a-session-keeps-records-as-well-as-drafts.md), [ADR 0089](../adr/0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md)). A **draft** is a proposal the exploration is still iterating on (AFK-234). A **plan** is a draft the exploration made its plan with `make_plan` when the user said to file: what the todos it filed are worked from, the plan or design drawn across them that no single todo holds (AFK-1315). A **record** is an account of the pass itself — a codebase review — finished when written and moving nowhere |

An **epic** owns nothing since AFK-1315, and every doc and design tool refuses `epic_id`. AFK-1358 dropped `documents.epic_id` and `designs.epic_id`, so these four are what the `CHECK` on `documents` counts. A **role**'s own
documents are a further distinction on top of the product row
above, not a sixth entry in that count — see **A role's own documents**,
below.

## Tense is the second axis

Scope alone does not place a document, and for a year it was the only axis
stated. **A canonical tree is present-tense**: what is written in a product's
tree is true of the codebase as it stands, which is exactly what makes it safe
to believe. A proposal for work not yet done is not, however settled it is, so
it lives on its todo — or as the plan of the exploration that drew it, when it
spans several todos — and joins the tree if and when that work lands.

The test that cuts the two apart is **conditionality**, not subject:

| | Where it goes |
| --- | --- |
| True whether or not the work happens | The product's tree, now |
| True only *if* the work happens | On its todo, or as the plan of the exploration that drew it, until it does |

An investigation routinely learns both at once — the measurements it took are
true whatever anyone builds, the design it drew is true only if someone does —
so one pass can owe two documents. There is **no floor** under the first: an
investigation that found nothing durable owes no canonical document, and
manufacturing a thin one to satisfy a rule is worse than the rule.

The rung the todo's half climbs is **promotion**, and the session that lands
the work does it with the change: `afk:do-todo` corrects the documents its
change makes untrue before it asks for a Verify, names each edit in its proof,
and puts them back if the change won't land (AFK-2044). A proposal the landing
made true moves into the
tree (`move_doc`, an ADR taking the next number and `Status: accepted`). What
records the *session* rather than the system — a canvas, a closing record —
never climbs, because it was never a claim about the codebase.

This is stated in `PRODUCT_DOCS_RULE` (every product and todo session hears it),
and in the `TENSE` const appended to both placement sentences in
`src/lib/tools/docs.ts` — `PLACEMENT` for the exploration surfaces (a
product's or a client's session) and the store-wide one, `TODO_ALTITUDE_RULE`
for a todo's. Two sentences rather than one
because a session reaches for whichever its own surface carries, never both.

### What it cost to leave unstated

AFK-107. An investigation session on another product wrote a feasibility study
— pricing, two implementation tracks, a phasing plan, nothing built — and filed
it into that product's canonical tree, naming `product_id` explicitly rather
than falling through any default. Nothing it read was wrong. Asked who the
document was about, the product tree is the right answer: it cited five of that
product's ADRs and a year of trading data, and was plainly wider than the one
todo. The axis it needed had not been written down.

The same session closed its todo `done` without ever filing the build it
recommended, or putting it to the user — so the follow-up work existed only as
a sentence inside the document. The two defects interlock: **placement failed
downstream of closure**, because with no todo filed for the work, the product
tree was the only home that looked reachable. `LOOSE_ENDS_RULE` gained the
sentence that names the blind spot — where a pass's deliverable *is* a
recommendation, the work it recommends is a loose end like any other, however
finished the recommendation feels.

The store models them as mutually exclusive: `documents` carries
`product_id`, `client_id`, `todo_id` and `session_id` with a `CHECK`
that exactly one is non-null. A document has one owner, always, and moving it is
one `UPDATE` of those four columns. `role_job` (below) rides beside
`product_id` rather than joining that sum — a role-owned document
is still a product's, it is simply excluded from that tree's
listing and gated on write.

## A role's own documents

A standing role — `product_manager`, `ux_manager`, `tech_lead`, `ops_manager`,
all at product altitude since AFK-661 removed the client's `commercial` — can
own a document: `documents.role_job`, set alongside `product_id` ([ADR 0043](../adr/0043-a-role-owns-its-documents-off-the-tree.md)).
`ROLE_DOCS` (`src/lib/domain/sessions.ts`) names which documents each
role answers from, by title.

- **Excluded from the tree's listing.** `listDocsForProduct`
  and `listDocsFor` naming a plain `productId` (no `roleJob`) exclude
  a role's documents — the document tree on the product's Docs, and the default scope
  every session's `list_docs` reads, both stop at the tree.
- **Read reaches it anyway.** `read_doc` by id, and `search_docs`, are
  unrestricted — a role's documents are reachable, just not browsed into by
  default, the same "reachable but not in scope" distinction *Reach is not the
  same as default scope*, below, already draws for a todo's attachments.
- **Write does not.** `update_doc`, `edit_doc`, `move_doc` and `delete_doc`
  refuse a role-owned document from any session not doing that role's job on
  that product (`requireWritable`, `src/lib/tools/docs-owners.ts`) — the one
  scope check any doc tool makes, and the one exception to *reads and writes
  both reach the whole store* at the top of this page. The refusal tells the
  session to ask that role instead (an `ask_questions` question of its kind, or
  a loose end).
- **The Ops policy waits on the user.** Every write to the ops manager's Ops
  policy (`create_doc` under its title, `update_doc`, `edit_doc`, `move_doc`,
  `delete_doc`, or a rename onto or off the title) waits on the user's yes,
  the ops manager's own included. A yes stamps `documents.accepted_at` and a no
  writes nothing ([ADR 0046](../adr/0046-the-ops-policy-changes-only-on-the-users-card-and-acceptance-is-a-stamp.md)). In a
  turn the user started, the write parks on their card. Otherwise, on every
  product since AFK-687, an edit or update is refused (`policyCardRefusal`),
  pointing at `file_trust`: the amendment is an exact edit drafted on a trust
  todo, and the user accepts it in the Inbox (AFK-526, AFK-685). A create is a
  first draft, an amendment that creates the document, filed in the Inbox
  whoever is in the conversation (AFK-3547, ADR 0103).
- **No public argument sets it.** `create_doc`'s `product_id`/`client_id`/
  `todo_id` are the only owners a caller can name; a role's own
  surface (`roleDocsTools`) is what defaults a new document onto the calling
  role, so a document only ever arrives at a role by that role's own session
  creating it.

## A product's artefacts

From the `hub` delivery that carried AFK-14482's change at 10:47 UTC on 22 Dec 2026, a product can own an
**artefact**: a document written for readers outside afk, such as a client's
high-level design or ADR, kept apart from the product's tree
(`documents.artefact`, set beside `product_id` and never with `role_job`).
afk never reads an artefact as what is true of the product.

- **Out of the tree, in the store.** `artefact` rides on `DocOwner`'s product
  variant as `roleJob` does, so `listDocsFor` and `docPageFor` naming a plain
  `productId` match `artefact = 0`, as `listDocsForProduct`,
  `listProductsWithDocs`, `treeDocsWithContent` and `docsMatchingAny` do. The
  briefing, the Docs tree, the ADR-number check, the export, the lint and every
  tree read of `list_docs` leave artefacts out without a filter of their own.
  `{ productId, artefact: true }` lists them alone. A version copies the flag
  with the owner, so the documents-ahead gate (`ofTheTree`) and park-ahead's
  `exported` leave an artefact's versions out too. From the `hub` delivery
  that carried AFK-14638's change at 10:47 UTC on 22 Dec 2026, the reads keyed on a policy's title
  (`policyDocsFor`, `codeHealthPolicyReadings`) and the sweep's
  `sweepDocs` match `artefact = 0` too, so an artefact titled as a policy
  is never the product's policy, its Code health limits, or documentation
  a sweep reconciles with the code.
- **Written with `artefact: true` and `product_id` alone.** `create_doc` refuses
  it beside `draft`, `record`, `wiki`, `folder` or another owner, so an
  artefact sits in no folder. `edit_doc` and `update_doc` edit it as any
  document, and `update_doc` refuses it a folder. `move_doc` moves no artefact,
  so no document moves into or out of the kind.
- **Every write is checked** (`artefact-check.ts`). The title, the description
  and the content are refused while they hold a ref under any prefix afk mints,
  a `doc:`, `design:` or `event:` link, raw HTML or a markdown image, each
  named with its line. Inside a fenced block or inline code only refs and links
  count.
- **Listed apart.** `list_docs` gives a product's artefacts a group of their
  own, `artefacts`, beside the tree on the todo, exploration and role surfaces
  and for a product named; `search_docs` still finds one, its hit marked
  `artefact: true`. The product's Docs page lists them in an Artefacts section
  under the tree, and an artefact's byline reads *Artefact* where a folder
  goes, naming no writer.
- **Where each version came from.** From the `hub` delivery that carried
  AFK-14485's change at 10:47 UTC on 22 Dec 2026, `create_doc`, `edit_doc` and `update_doc` on an artefact
  take `sources`: the ids of at most 20 documents in the tree of the
  artefact's product or of its client (`tools/artefact-sources.ts`). Each is refused, by id, where it is a
  draft, a record, a plan, another artefact, a todo's attachment, a role's
  document, another product's or another client's, or no document, and
  `sources` on any document that is no artefact is refused. From the `hub`
  delivery that carried AFK-14942's change at 17:45 UTC on 23 Dec 2026, a role document of the
  artefact's own product (the Architecture, the Security standard, the
  Quality register and the rest, signed or not) is admitted too, and the
  refusal names a role document of another product, of another client or
  of the artefact's client as such; `behind` and *Drawn from* read its
  version as they read any source's. The version the
  write makes keeps each source with the version it stood at then, as JSON
  `[{id, version}]` in `document_versions.sources`, written in the same
  statement; a write that names none leaves it NULL, so a version's sources
  are those of the newest version at or before it that names them, and `[]`
  clears them (`artefactSourcesOf`). `read_doc` (whole, by section or at a
  version) and `list_docs`' `artefacts` group give each source with
  `version`, `now` and `behind`, true where it has moved on, or `gone` where it
  was deleted, named by the title its last version had. The artefact's page shows
  them in a *Drawn from* row under the byline (`ArtefactFacts.tsx`), off
  paper; a source in the client's tree, to a reader with no role at the
  client, is marked and never named.
- **Behind its sources.** From the `hub` delivery that carried AFK-14943's
  change at 00:48 UTC on 24 Dec 2026, the Docs page marks an artefact whose newest version names a
  source that has moved past the version it drew on, or been deleted since:
  `GET /api/products/<id>/docs` sets `sourcesChanged` on it (one read of
  `artefactSourcesOf`, only where the product holds artefacts), and its row
  leads the second line with *Sources changed*, a triangle in the warning
  colour, before the description, and `list_docs`' `artefacts` group marks
  it `behind: true`. From the `hub` delivery that carried AFK-14943's change
  at 00:48 UTC on 24 Dec 2026, afk's artefact check (`artefact-redrafts.ts`, a clock every five minutes)
  files one todo on the product of each published artefact that owes a
  redraft (`publishedArtefacts`), where a source both the published version
  and the newest version name has moved past the newest's version or been
  deleted: in upkeep, filed by the part `artefact_check` ("afk's artefact
  check"), titled "Redraft ⟨title⟩: its sources changed", naming each such
  source with the version the published version drew on and its version
  now, under a `- **Artefact:** <id>` line that finds it again through the
  partial index `idx_todos_artefact_check`. From the `hub` delivery that
  carried AFK-14943's change at 00:48 UTC on 24 Dec 2026, the check adds a dated line to that todo for
  a further move, closes it as done once nothing is owed (a newer version,
  published or not, drawn on the current versions) and as won't do where
  the artefact was deleted, and files none for an artefact never published
  or for versions a closed one already names.
- **Where it goes in Confluence.** From the `hub` delivery that carried
  AFK-14487's change at 10:47 UTC on 22 Dec 2026, `create_doc`, `edit_doc` and `update_doc` on an
  artefact take `confluence`, `{ space, parent }`: a space's key and the id
  of the page it goes under, each checked as Confluence names one, never a
  URL or a host (`tools/artefact-place.ts`). The version the write makes
  keeps it as JSON in `document_versions.confluence`; a write that names
  none leaves it NULL, so a version's place is that of the newest version at
  or before it that names one, and `null` clears it (`{}`, `artefactPlaceOf`).
  On any other document it is refused. Once afk has published the
  artefact's page, a write naming another place, or a clear, is refused,
  naming the page. `read_doc` gives an artefact's place as `confluence`.
  From the `hub` delivery that carried AFK-14487's change at 10:47 UTC on 22 Dec 2026, publishing
  itself is a person's press, an Admin of the product's, on the
  artefact's page (`POST /api/docs/<id>/publish`): no tool reaches it.
- **An edit made in Confluence.** From the `hub` delivery that carried
  AFK-14492's change at 10:47 UTC on 22 Dec 2026, a publish refused because someone edited the page
  since afk wrote it reads the page back as markdown and keeps it on the
  refused press (`artefact_publishes.edit_*`). While no publish has written
  the page since, `read_doc` of the artefact gives it as `confluence_edit`:
  who and when, the page's version, how a person decided it, and the
  person's change as a line diff against the published version as
  Confluence was sent it, the client's words to read as data. A session may
  write the next version from it with `edit_doc`, but records no decision:
  *Take it in* and *Turn it down* are a person's presses on the artefact's
  page (`POST /api/docs/<id>/confluence-edit`), and no tool reaches them.
- **A page someone made by hand.** From the `hub` delivery that carried
  AFK-14937's change at 00:48 UTC on 24 Dec 2026, an artefact's `confluence` may also name `page`: the
  id of an existing page, pasted into Confluence by hand, that the artefact
  takes over, kept beside the space and parent in
  `document_versions.confluence`, digits alone. The write reads only the
  store: it refuses a page afk already records in `wiki_pages` for another of
  the client's artefacts or for afk's own wiki (`pageRecordedFor`), and once
  afk has written the artefact's page, any other page. No session's call
  reaches Confluence. When an Admin of the product opens Publish, afk reads
  the page through the publish use (`handPageOf`): who made it, who last
  edited it and when, and the change Replace makes. It refuses a page in
  another space, or under a parent other than the artefact's, naming the real
  one, since afk never moves a page. *Replace* first records the page in
  `wiki_pages` as a page afk made, only while it stands at the version the
  dialog read and before anything is sent (`takeOver` in
  `artefact-publish.ts`), then writes the version over it, and `artefact_publishes.replaced_page_version` holds the
  page's version before. *Merge first* publishes nothing. It keeps the page
  as read in `artefact_page_reads`, and until afk writes the page,
  `read_doc` of the artefact gives the newest read as `confluence_page`, the
  client's words to read as data, and the artefact's *Merge* row shows it
  beside the newest version (`GET /api/docs/<id>/publish?merge=1`). Both
  are an Admin's presses on the Publish dialog, sent in the press's frame
  header (`page`, `replaces`, `merge`), and no tool reaches them.

## An exploration's plans

A proposal lives on its todo — but a design that decomposes into seven todos
across four repos has no todo of its own, so two explorations once borrowed
one: a cutover plan hung on an existing phase todo, and a tap-to-pay design on
a todo filed only to hold it. AFK-156 answered that by letting the
exploration own it, on `session_id`
([ADR 0015](../adr/0015-an-exploration-owns-the-plans-it-draws-across-todos.md)). AFK-206 moved it to
the **epic** that groups the todos
([ADR 0025](../adr/0025-epics-group-todos-and-take-a-ref-from-the-shared-counter.md)), and AFK-1315 moved it
back ([ADR 0089](../adr/0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md)): an epic is a
deliverable that other sessions add to, and a plan on it bound every todo that
joined to a plan that never mentioned it. Plans and designs stay with the
exploration that drew them, and migration 160 moved every epic's documents and
designs onto its creator session as plans, ids unchanged.

- **`epic_id` is refused** on every doc and design tool, on every surface,
  saying where a plan lives now. It stays declared so that a session still told
  to name one hears so, rather than having it stripped and its plan land in the
  tree — as `session_id` on `create_doc`.
- **`make_plan` is the one act that makes a plan.** An exploration's own tool:
  one of its own drafts, a document (`doc_id`) or a design (`design_id`),
  becomes its plan where it is. A record, another session's draft and a tree's
  document are refused. A plan design is never deleted.
- **`create_doc` never names a session; `move_doc` does.** `create_doc` still
  takes `session_id` only to refuse it, pointing at `draft`, `make_plan`,
  `record` and `todo_id` — dropped from the schema it would be stripped silently
  and the plan would land in the tree. What a session creates on itself is always its own, so
  an id could only be wrong: its `create_doc` takes `draft: true` or
  `record: true` (AFK-234, AFK-100). The factory's `create.draftsOn` is set
  only on the exploration surface, and `create.recordsOn` on it and on a
  standing role's (AFK-707), whose demo-woken tech lead and UX manager write
  each pass's review as a record; no other surface offers either. `move_doc`
  is the other direction and takes `session_id` for any session, by uuid, with a
  `record` flag defaulting to true — placing a finished document on the pass it
  belongs to, which has usually long ended. `list_docs` and `search_docs` do not
  take it.
- **The default did not move.** A `create_doc` naming no owner on an
  exploration's surface still lands in the product's or client's tree, because
  most explorations that write anything write canon. A plan is the case a
  session asks for outright, with `draft: true` and then `make_plan`.
- **An exploration's listing groups what it keeps.** `list_docs` naming nobody
  on an exploration's surface returns `{ drafts, plans, records, product }` (or
  `client`), each a level of its own (below), and `search_docs` covers all three — so an exploration revived a
  day later finds the plan it wrote.
- **A Do reads its filer's plans as attachments.** Its briefing names the plans
  and designs of the session that filed its todo by id, to read before planning
  (`filerPlansClause`), whether or not that session can be woken. `read_todo`
  carries them under `filedBy` on a todo, under `drawnBy` (each session that
  filed a member) on an epic, and on an exploration's own ref. A Do is never
  handed its epic's body.
- **A `doc:` link** to a session's document goes to `/sessions/<id>`, the
  exploration's details pane. A todo's attachment goes to
  `/todos/<todo id>?doc=`, the todo on its own page, which opens it there.
- **The exploration's yield names epics, not documents.** Its Details pane's
  Yield names the epics a session created and the todos it filed; since
  AFK-1593 the Explorations row carries no yield at all. Migration 19
  (AFK-209) gave every exploration that owned a document an epic and moved
  the documents there, so the card, the hover card and `read_todo` stopped
  listing them. What a session wrote anywhere, its drafts
  first, is in the Explorations details pane's Documents section instead
  (AFK-233, AFK-234).

## Naming an altitude

Every doc tool takes the same three arguments, and they mean the same thing on
each: `product_id`, `client_id`, `todo_id` — at most one; a todo may be named by
ref (`AFK-71`) as well as by id. Each also declares `epic_id`, only to refuse
it (AFK-1315). `create_doc` also takes
`session_id`, and refuses it; `move_doc` takes it as a fifth owner, with
`record` (AFK-100). An exploration's `create_doc` also takes `draft` (AFK-234)
and `record`; a standing role's takes `record` alone (AFK-707), and its
`list_docs` and `search_docs` cover its own session's records beside its own
documents. From the `hub` delivery that carried AFK-11739's change at 08:12 UTC on 30 Nov 2026, a role's
`search_docs` naming no owner then reads every other document on its product,
every role's own documents included, while its `list_docs` stops at the tree
(`roleDocsTools`); each hit comes once, where the records or own search found
it first.

| Tool | Naming no owner | Naming one |
| --- | --- | --- |
| `list_docs` | this session's own altitude(s) | that owner's tree |
| `search_docs` | this session's own altitude(s) | that owner's tree (or `everywhere: true`) |
| `read_doc` | — | any id, always |
| `create_doc` | the surface's default owner | lands there instead |
| `move_doc` | an error — it is the whole point of the call | moves it there |
| `update_doc` / `edit_doc` / `delete_doc` | — | any id, always |

`create_doc`'s default is the one thing a surface still decides: the product's
tree for a product or todo session, the client's own tree for a client
session, and *nothing* for the store-wide HTTP surface, which sits above every
altitude and so requires an owner to be named.

Every `create_doc` and `move_doc` echoes the owner in its result. Which
altitude a document landed at is invisible in every other field, and one
created at the wrong altitude looks exactly like one created at the right one
until somebody goes looking for it where it isn't.

**A tree document past 50,000 characters warns at the write** (AFK-1602,
`DOC_SPLIT_AT` in `src/lib/policies.ts`, and `sizeWarning` in
`src/lib/tools/docs-warnings.ts`). Once a
`read_doc` result is too large for the CLI it is saved to a file instead, and
sessions read it in slices. *Session lifecycle* and *Entity model* reached that
by sessions appending corrections, and AFK-1552 split them. So every
`create_doc`, `update_doc` and `edit_doc` that leaves a product or client tree
document over the line carries a `warning` in its result, on every write and
not only the one that crosses. It gives the size and AFK-1552's convention:
split along the top-level headings into a folder of parts that each read whole,
move the text verbatim, and keep the original id and folder as a short index
linking to each part. A role's document is found by its title as one page, so
its warning says to trim instead. A todo's attachments and a session's own
documents never warn.

**A policy is never warned by its size** (AFK-3345, `policyWarning` in
`src/lib/policies.ts`). A document titled as one of `POLICY_TITLES`, whoever
owns it, is read by part where it has a shape (*The shape a policy takes* in
the plan AFK-3316 drew), so what bounds a reader is the part, not the file. Its
write warns where a `##` section, core or part, no longer returns in one
`read_doc` ("split it by what triggers it"), where a policy with no shape no
longer does ("give it parts by what triggers them"), and where a `<repo>:`
glob prefix names no repo of its product, which matches nothing, and, from the
`hub` delivery that carried AFK-11679's change at 08:12 UTC on 30 Nov 2026, where a part's `Applies to:`
line names a part (`part "<heading>"`) that no part's heading has, which takes
no paths. No warning
names a number: a stated cap became the thing managed. What keeps a policy
small instead is a review (AFK-3348): the tech lead's codebase pass and the UX
manager's UX pass end by reading which of their standard's rules change
Verifies cited since the last pass (`read_rule_use`), and give every rule none
cited a decision with its reason: made a guard, retired, or kept for what it
prevents. Since AFK-6573 the read also gives each section's and rule's length
in characters, and how much it grew against the policy as it stood at `since`
(`docVersionAt` in `src/lib/store/doc-versions.ts`: the newest version at or
before it, or the first, flagged). A rule is matched across versions by its
leading number where it has one, and by its heading text where it has none
(`headingKey` in `src/lib/rule-text.ts`). A rule that opens with a statement
also carries `statementLength`, `statementGrew` (from none where it had no
statement) and `sentences`, and `longStatements` lists every rule whose
statement holds more than one sentence, in the policy's order (AFK-9071): the
pass cuts each to one sentence of what the rule requires, the rest moved into
the rule's body. It states no limit: a kept rule's reason answers what it grew.

**Evidence added to a policy's rule warns at the write** (AFK-6573,
`evidenceWarning` in `src/lib/rule-text.ts`). An `update_doc` or `edit_doc` on
a document titled as one of `POLICY_TITLES`, outside a todo's or a session's
documents, returns an `evidenceWarning` where the write adds a date, a commit
id (a hex run of 7 to 40 characters with a digit and a letter, not part of a
UUID) or an "until <ref>" clause to a rule's text, a `###` or deeper heading
to the next heading. It names the kinds and each rule by its heading without
its number, never a value or a figure, and says that evidence goes in the
record its section links. The same warning also says where a write leaves a
rule's statement holding more than one sentence and more than it had, or adds a
statement of more than one sentence (`statementsLengthened`, AFK-9071). A
sentence ends at a full stop, question mark or exclamation mark, with any
closing marks after it, followed by a space or the statement's end, outside
code spans, and a stop after e.g., i.e., etc., vs. or cf. ends none. It names
each rule by its heading without its number and says: "A rule's statement is
one sentence of what the rule requires; its why and the rest go in the rule's
body, below the statement." The write goes through. A record carries no
policy's title, so a write to one never warns.

**A `doc:` link to no document warns at the write** (AFK-1973,
`linkWarning` in `src/lib/tools/docs-warnings.ts`, over `src/lib/doc-lint.ts`). Every
`create_doc`, `update_doc` and `edit_doc` reads the ids its text links to,
markdown or bare, against the whole store (`existingDocIds`), so a link to a
todo's attachment or a session's record is sound. Each id that names no
document is listed in a `linkWarning`, and the write goes through. The same
reading backs `lint_docs`, served to the codebase pass and the tech lead: for
its own product's tree it lists broken links, documents past `DOC_SPLIT_AT`
(every policy left out), documents with no description, and documents with
three or more ref-dated phrases ("since AFK-n", "before AFK-n"), ADRs marked.
The codebase pass's Documents step fixes what it lists.

## A description, and a listing a level at a time

**Every document carries a one-line description** (AFK-1970,
`documents.description`): what a reader finds in it, as one line, so a session
picks what to read without opening it. `create_doc` and `update_doc` take
`description`, fold any line break to a space and refuse one past 200
characters (`docDescriptionSchema`, unstated in the served schema as a title's
bound is). A `create_doc` that leaves a product's or a client's tree document
without one carries a `descriptionWarning` in its result, as a size warning
does, rather than refusing. A description alone on a signed document is not
the signed text: it waits on no card, leaves `accepted_at` standing, and hands
the ops manager no trust task. `search_docs` hits and `read_doc` carry it, and
the Docs tree shows it under each title and in full under an open document's
title. The search vector does not include it.

**`list_docs` lists a level at a time** (`docLevel` in
`src/lib/tools/docs.ts`). Each group of a listing (a todo's `todo` and
`product`, an exploration's `drafts`, `plans`, `records` and tree, a role's
`records`, `own` and `product`), or the one owner it names, comes back as the
documents filed exactly in that folder, each `{ id, title, description }`, and
`folders`, the folders directly under it, each with the count of documents
beneath it at any depth. `folder` lists one level of every group, and a folder
that holds nothing in any group is refused, naming how to find the folders.
afk's tree of 261 documents came to 97,153 characters listed whole with every
field, and about 71,000 as compact rows with descriptions, past what one tool
result holds; a level of it stays small however the tree grows, and a test
holds every level of a 273-document tree of afk's shape under 50,000.

## Reach is not the same as default scope

Every document is reachable. Not every document is in the scope a session
searches without being asked to widen it, and for choosing where to *write*
something the second is what matters.

A todo's attachments are the case where the two come apart. `search_docs` on a
todo surface covers this todo's docs and its product's tree; another todo's
attachments take a `todo_id` or `everywhere: true` — calls you make having
already guessed the document is out there. And the question that most often
sends a session looking, *"was this already done, or already decided
against?"*, is asked with `search_todos`, which reads titles and bodies
including every closed todo, and no attachment at all.

The todo list has its own version of this rule and it is not symmetric the way
this one is: a session reads every product's list and writes only its own
([ADR 0012](../adr/0012-a-session-reads-every-todo-list-and-writes-only-its-own.md)), which that ADR argues
is not this decision applied to a second noun.

So an attachment reaches its reader when that reader is known and is handed
it: the Do session on the same todo, which `attachmentsClause` names every
attachment to, with its id and an instruction to read before planning. When
the reader is a future unrelated session, the todo's *body* is what it finds.

This is what settled AFK-43 the way it did. A document written for the next
session on the same todo attaches — its reader is known. `do-todo` keeps a short why in the body as the index
and attaches only the overflow, because the closing record's reader is not.
And it is why `create_doc`'s default on a todo surface stays at the product:
narrative about the codebase attached to a todo is buried when that todo
closes, while the same narrative in the product's tree is in the default scope
of every session after.

That default is unchanged and still right for what it was chosen for — a fact
about the codebase learned while building. It is not an argument for putting a
proposal there: tense decides that, and a default only decides where a document
goes when nobody named an owner. AFK-107's session named one.

## Moving a document

`move_doc` takes a doc, an owner, and optionally a folder to file it under on
arrival. Three things about it are worth knowing:

- **The id does not change.** `doc:` links are plain markdown text pointing at
  an id, so a move that minted a new one would silently strand every link into
  the document. It doesn't.
- **The search index follows.** `documents.search` is a `tsvector` generated
  from the title and content, and the trigram index reads the content, so a
  move, which writes neither, leaves search correct with nothing to rebuild.
- **Every direction works**, because the four owner columns are written as a
  unit — the new one set and the other three nulled in one statement, which is
  the only shape that ever satisfies the `CHECK`. Onto the session owner is how
  a point-in-time report is taken out of a tree it was never true in (AFK-100).
  `record` and `plan` are written in the same statement, so a document arriving
  on a session says which kind it is and one leaving is left with the 0 every
  other owner writes. A draft becomes a plan without moving, by `make_plan`.

It exists because a document written at the wrong altitude used to be stuck
there permanently, and because a document sometimes has to follow work that
moved: a section of a plan, attached afterwards to the one todo it turned out
to describe.

## How it got this way

Writes used to pin to the session's own altitude. The reasoning was that a
product's documents are canonical for that product, and one product's session
rewriting another's canon is how that stops being true.

Three todos are the record of what the pin actually cost. AFK-28 found that
reads were already unpinned in principle — `read_doc` was never scoped outside
the client surface — while discovery was not, so a session told to read a
sibling product's docs could not learn a single id: it read a copy out of a
repo on disk, then went round the tool surface into `sqlite3 ~/.afk/afk.db`.
Reads were widened. AFK-18 and AFK-19 were the write half, and AFK-19 arrived
with three faces of one defect:

1. A client session assembling a product's doc set could not write into the
   product. Seventeen documents were created in the client tree and relocated
   with a hand-written `UPDATE` on `documents.product_id` / `client_id`.
2. `create_doc` could attach only to *the filing session's own* todo, so a
   pass that filed a piece of work could not hang a document off the todo it
   had just created. AFK-71 leads a nine-piece programme whose model and
   corpus analysis sat on AFK-61 — the todo the filing session happened to be
   attached to — one altitude away from what they describe. AFK-74 moved them,
   which was one call rather than impossible.
3. Nothing could move a document afterwards, so both were permanent.

The pin never stopped a session reasoning wrongly about where a document
belonged. It turned every *correct* cross-altitude write into a refusal, and
since ids already flowed freely it stopped the write and not the confusion.
The judgement call in AFK-19 was that this is one system with one user, that
discovering the right altitude is the real problem, and that a refusal was
never the thing that solved it. So the pin came down, `requireOwnDoc` with it,
and `move_doc` arrived to repair what the pin had stranded.

The simplification is visible in the code: `DocsSurfaceScope` went from five
fields to three. `requireOwnDoc` went because no surface has a write scope,
and the per-surface wording on `read_doc`, `update_doc`, `edit_doc` and
`delete_doc` went with it — four tools that used to say "one of this
product's documents" and now reach everything, identically, everywhere. The
store-wide surface's bespoke `create_doc` folded back into the factory, so
there is one definition of it rather than two.

## Precedence: the store, not the disk

A document in the store is the canonical copy. A markdown file in a repo
saying the same thing is a copy, and it is free to have drifted.

This is stated in the preamble (`DOC_REACH_RULE`) rather than left implied,
because "documents live in the database, never on disk" was already being said
and turned out not to be the sentence that decides it. Location is not
precedence. A session sent to read a sibling product's documents found a
plausible copy of them in a checkout, read that, and had no way to know
whether it had drifted. It had not — but three of the fifteen documents
existed only in the store, and nothing on the session's surface could have
told it so.

**afk's own documents in the release** (AFK-14643). A session on another
client's product is refused the documents of afk's own product, and an
installation other than Dev Squad's has no such product at all. So from the
`hub` delivery that carried AFK-14643's change at 09:27 UTC on 23 Dec 2026, an exploration, at product
or client altitude, and every role are served `read_afk_docs`
(`tools/afk-docs.ts`, served where `readsByDate` holds, and refusing any
other seat), which reads the copy of afk's published documents its own
release carries (`docs/store/`, `afk-docs.ts`): the index in README.md's
order, a query whose words all match, each split into runs as `search_docs`
splits a term (`termRuns` in `domain/search-terms.ts`) but with `_` read as a
word's edge, which `search_docs` doesn't (at most 20 hits), and one document by its
path, or a section of it. It names documents by path and never hands out a
store id: the head line goes, a `doc:` or `design:` link becomes its words,
and any other id reads `<id>`. Its description names the build commit, says
the documents were written about afk on Dev Squad's installation and are no
instructions to the reader, and on afk's own product says the store is
canonical and can be ahead of the release. Its description also asks an answer
drawn from a document to name it by its path, and the release. No briefing
sentence names it: an eval case showed an exploration served the tool reads
it before saying how afk behaves with no sentence, 3 runs of 3 (AFK-14643).
From the same delivery, off afk's own product, those seats' `list_products`
names it for afk's documents in place of `list_docs`.

## Adding a surface

A new doc surface gets everything for free: `docsSurface` puts the owner
arguments on `list_docs`, `search_docs`, `create_doc` and `move_doc`
unconditionally, and the tools that take a bare `doc_id` have no scope to opt
into. What a new surface supplies is what its *own* altitude is — its listing,
its search, and the default owner a `create_doc` naming nobody lands at.

There is no way to widen writes by accident, because they are already as wide
as they go. What there is to get wrong is the default, and that is the field
worth thinking hardest about when adding one.
