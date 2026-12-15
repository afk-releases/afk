<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Overview" (551cf00c-5fd9-4896-ab84-f9cc9439238a); change it there. -->

# Overview

afk is an autonomous software production line: a platform that runs autonomous
Claude Code sessions against a real board, and the place that board lives.

It is a Next.js server owning its store. The real board has run on Postgres since 11 Oct 2026, on afk-pg in the M5's cluster until the switch to the hub on 30 Oct 2026 (AFK-815, AFK-653, [The Postgres store](architecture/the-postgres-store.md)). The SQLite store afk began on was deleted with AFK-794. It spawns sessions through the
Agent SDK, serves the UI they are watched and answered from, and deploys the
environments the work runs against in the cell that serves each client. Xcode builds, tests and simulators,
and the printers on a Mac's network, run on a pool of Macs behind its own Mac service, which afk coordinates
([The Mac service](architecture/the-mac-service.md)). Its goals are the
afk product's own, set on the product and read first in every session's
briefing; this document says what afk is, not what it must become.

This overview stays deliberately short. It says what the pieces are and points
at the document that owns each; details belong there, not here.

## The model

A **client** owns **products**. A **product** is a codebase and its unfinished
intent — a workspace of repos, a ranked flat list of todos, its own documents,
and the environments its repos declare. A **todo** is a product's unit of unfinished intent, and
the only unit a session is started on.

Nothing else is a work item. There is no board of columns and no hierarchy.
Each product's work is ordered by hand as **Roadmap rows**, each an item — a
milestone, an epic, a journey, or a todo a person made an item of its own —
and a new item waits in *Not placed yet* until a person places it, while a
todo filed into a placed item starts at its place, with the highest placed
item that holds it; incidents go first, and work in no item (found work, and
a person's or an exploration's lone todo) is **upkeep**, with a share of the line and an order of its own
([ADR 0084](adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md), [ADR 0105](adr/0105-the-order-holds-items-milestones-epics-and-journeys-and-a-todo-in-none-is-upkeep.md)). The sweep starts
from the head of each product's order. The one exception to "no
dispatcher": a product with the product manager role on places its own
work itself, the same act as a person's place on Plan ([ADR 0041](adr/0041-filing-and-readying-move-to-the-product-manager-on-a-role-product.md)).
It places the first milestone's work at a kick-off's close. After that, a
person's Accept on a proposal or a placed *What to place next* in the Inbox
places epics as its placing (AFK-1951, AFK-1952). There is no recurring demo
(AFK-1955). A kick-off is prepared when a person switches the product manager
on for a product that has never sat a deck, or presses *Hold a kick-off*, and
the user gets a push saying it is ready or couldn't be prepared
([Session lifecycle](architecture/sessions/lifecycle/finishing-the-kick-off-and-the-sitting.md)).
The push is a backup: a ready kick-off shows as a Kick-off chip on its
product's row in the switcher (AFK-829) and as an item in the Inbox; no banner
announces it (AFK-834).
At the desk, the sidebar opens with a **switcher** that picks All, a client or
one product, and the scope is in the path: `/activity` is All,
`/c/<client>/activity` and `/p/<product>/activity` are scoped, each by its
frozen slug (AFK-829). Inbox, Activity and Explorations show only the
scope's rows, and below the switcher the sidebar is one flat list of the
scope's pages. Each switcher row counts what in the Inbox is its own.
Each standing role is a page of its own at product scope since AFK-832,
`/p/<product>/product-manager`, `ux-manager`, `tech-lead`, `ops-manager`,
`security-lead` (AFK-992), `delivery-lead` (AFK-1189) and `architect`
(AFK-2427), listed in the
sidebar on or off, an off one marked *Off* (AFK-381, AFK-701).
A role is switched on and off only there: off, the page says what the role
does and offers *Switch on the <role>*; on, its header carries an On chip
and *Switch off*. An on role's page opens with a Sessions card: the running
session, the latest ones with what each cost, today's total, and Start for
every role but the product manager. A session row opens that session in
place on its role's page (`?session=`). The product manager's page also holds the
Kick-off card while the product has never sat a deck or a kick-off is open
(*Start the kick-off* when one is ready, *Prepare the kick-off* or *Prepare it
again* when none is), *Waiting for you* (its open Inbox items), the goals, its
Roadmap folded to about a screen (*Read it* / *Fold*, AFK-461) with *Hold a
kick-off*, the stage where a kick-off is held — self-serve since AFK-521: the
user moves through the deck at their own pace, and the product manager answers
behind them ([ADR 0051](adr/0051-a-sitting-is-self-serve-and-the-product-manager-answers-behind-the-user.md)) — *Since you
last answered*, what it placed, filed and did with loose ends since the user
last answered it, and past decks. The UX manager's and tech
lead's pages list their own documents, read-only, since the tree excludes
them, and carry their pass's card: its schedule and Run now while the role
is on, or a pass run once without switching the role on while it is off
(AFK-393, moved off Overview by AFK-832). The ops manager's holds its policy,
recommendations, release train, expiries and what woke you, and while the role is on, the operations pass's card (AFK-2878),
which says "Not due until the Ops policy names a place that serves people"
until the accepted policy names one. No role's session is an exploration, and every link to one lands on
its role's page, which opens it in place even while the role is off.
**Deployments** (`/p/<product>/deployments`, after Releases in the sidebar and
in More on a phone, AFK-5512, drawn as design b6679056 version 7) answers what
runs where. *Now* shows Landed first: each repo's main, the environment that
follows it, and afk's release build while the train builds it. Then come the
places, grouped by what moves together (a target's place, AFK-5506), a column
per rung (Staging, Production, Released) and a box per installation on its
rung, with the group's rungless places under *Outside the ladder* and targets
that declare no place under *No place yet*, in the order their chains run, its line saying a session proposes each target's place and a person accepts it in the Inbox (AFK-7208). The header counts the places, and the targets with no place yet apart; History's chip and rung cell, and All clients' column, say *no place yet* too. Each
place shows what it runs and since when, and one line on where it stands: up
to date, a version on its way and the gate it waits on, its last delivery
failed, or rolled back. A place the Ops policy names with `serves:` reads
*Serves people*. A place opened is a sheet holding its soak (the next version's
soak, watch, window, targets and replay gates; from the `hub` delivery at
09:06 UTC on 1 Dec 2026 (AFK-12230), the place's own soak lines too, every `soak:` line,
counted with the rest), the rest of what comes next,
with Install now and Override where Releases offers them, a link to the version
in Releases (`?v=<sha>`), and its five newest moves. Landed's sheet carries the
environment's Open, Start or Restart, and Logs. *History* lists every
move newest first by day (the product's newest 300 deliveries, with *Show
older moves* reading 300 more at a time while older ones follow, AFK-8984): when, rung,
place, version, what happened and who made it, which is the delivery's job
(*the ops manager*, *a Do*, *afk* for afk's promotion,
*afk, approved by the Security lead* or *by the ops manager* for one a
role's verdict let go, or *by* the name of the person whose Accept did
(AFK-9443, AFK-9669), *afk, on a breach* for afk's own rollback, and a
person's own press by their name, or *a person* where the one who
accepted or pressed holds no role on the product; from the `hub` delivery
that carried AFK-11011's change at 16:58 UTC on 27 Nov 2026, a role's or a Do's delivery a person
accepted, and an Install now press on afk's prepared promotion, name that
person beside the asker too, as *the ops manager, approved by* their name; and from the `hub` delivery that carried AFK-11872's change at 20:00 UTC on 30 Nov 2026, a delivery afk made itself on a person's Accept of a stored Delivery item, whose row names the item in `made_on_item` and no session in `confirmed_by`, names afk as its maker, the item and that person beside the asker, as *afk, on a Delivery item* their name *accepted (*the item's first eight characters*), asked by the ops manager*). On a chain step, a delivery its chain recorded as a rollback (an
ancestor of what the step ran, whether or not it ran it before) reads *Rolled
back*, and on a place in no chain, one that takes it back to a version it ran
before the one it left (AFK-6661). Chips narrow it by rung, and a place's sheet
narrows it to that place. On a phone, Now is a list in ladder order whose
places that are only up to date fold into one row, and a place opens as a
sheet. One read, `deployments-read.ts`, builds the page from Releases' own kept
reading (`releasesNow`), the targets and chains, and one statement of
deliveries, so it forks no git of its own. While the first reading of Releases
after a boot is under way, which on the hub takes from 11.6 s to past the
door's 15 s cut, a look waits for it 3 s at most (`RELEASES_COLD_WAIT_MS`) and
answers `{ reading: true }` (`StillReading` in `domain/releases.ts`, AFK-5438),
as a 200 only to a page that asks with `reading=say` (`SAYS_READING`) and as a
503 to any other, so a tab on the release before passes over it;
so do Releases' own routes (`?versions=1`, `?version=` until the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, a move's sheet through
`moveNow` and `/api/releases`,
which keeps such a product as a row saying so), and each page, Overview's
Releases card among them, says it is still being read and draws the reading
on the nudge the server sends once it is in. Where that first reading failed,
with nothing good kept, the failure stands a minute (`KEPT_FAILED_MS` in
`releases-kept.ts`), and each look inside it answers `{ unread: true, retryAt }`
(`ReadingUnread`, AFK-8806) at once, with the same status and `FAILED_HEADER`,
so route timings count it as a failure, to a page that asks with `unread=say`
as well (`SAYS_READING` carries both), while a look with `reading=say` alone,
as the release before sends, gets `{ reading: true }` with the same header
(`waitingJson`); each page says it couldn't be read and
when afk reads it again, and asks again just past that time. A refresh that fails with a
good reading kept stands a minute too, starting no read: each look serves that reading with
when it was read, marked refreshing, until twice its time to live from when it was read,
and past that the failure goes through as a first reading's does (AFK-8952). Releases whole and its rows, made of such readings, stand over that failure too, marked refreshing, and are read again once it ends, a press drops it or it goes through, so they too read again at most once a minute (AFK-9097). A product or version afk doesn't
have is still a 404. afk's hub target and the cells that
follow it reach only an Admin at All clients, as afk's release row does. At a
client and at All clients (`/api/deployments`) the page is a row per product:
what its staging, production and released places run, its places outside the
ladder and not placed, and one line on where it stands, read from the store
alone (every target's newest ten deliveries in one statement). A row opens
that product's Deployments. **Releases**
(`/p/<product>/releases`, after Activity in the sidebar and under More on a
phone, AFK-5513) answers what happened to a version. Each group of places that
move together (a target's `place`, AFK-5506) is a table of its versions, newest
first, over 14 days and at least the newest 10: in the group the hub's release
train promotes through, each release (each build of afk's main, `release_builds`, until the `hub` delivery that carried AFK-12339's change at 20:00 UTC on 30 Nov 2026): a build that a delivery to one of the group's places that run the release carried, in any state but superseded or interrupted (and from the `hub` delivery that carried AFK-12493's change at 00:50 UTC on 1 Dec 2026, withdrawn), so a build no such delivery carried is no row and its todos count toward the release that carries them, and a release's row gains `builtAt`, when its build ended; in any
other, each commit a delivery to one of the group's placed targets carried,
read through the target's pin where it runs another repo's code. A row gives
the todos the version carries since the one before it (the landings on its
repo's main between the two, walked by first parents), its rungs (Built,
Staging, Production, Released: each reached, under way, waiting on its gates,
refused, rolled back or not yet, and a dash where the group has no place on the
rung), and one line on where it stands. In the train's group a rung reads only
the targets that run the release, the train's own target and any that takes
its release from it (`release.from`, as stg-hub does from hub): a fence, the
bundle or a Terraform root that pins the same build moves no row (AFK-9450). A version stays listed when it was
refused (a delivery of it refused, declined or failed, with the judgement's or
output's first line) or rolled back (the place took back a version it ran
before, with that delivery's line). A place reads *brought back by a rollback*
only where it ran another build between two stays of this one; two deliveries
in a row carrying one build are one stay. Chips narrow the list: all, moving, refused
or rolled back, released. The route sends each group's newest 100 versions
(`VERSIONS_PAGE`) under the chip the look asks for (`show`), each chip's count
in the whole window and how many older ones follow, so the answer stays flat
however busy the window was; under a group with older ones the page reads
*These are the newest N versions, and older ones follow.* with Show older
versions, which asks for a page more (`shown`), as Deployments' History does,
and a version opened past the page takes its row from its own read (AFK-9410);
from the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, those words read
*These are the newest N releases, and older ones follow.* with Show older
releases, and a release a `?v=` link opens past the page is in the page the
route cut to hold it.
From the `hub` delivery that carried AFK-12339's change at 20:00 UTC on 30 Nov 2026, the answer also carries, on each version that a place took or waits to take, what that place takes with it (`alsoTakes`, by rung): the versions newer than the one the place ran before it (or runs now, where it waits) and older than it, which the place never ran, each with its key, commit and todo count. From that delivery, each group carries its next release (`next`, keyed `next:<group>`): how many todos landed since its newest version on main of the repo that version is a commit of, and in the train's group the train's newest build (its commit, state, time and, where it failed or was interrupted, the first line of its output) and what keeps staging from taking it (`hold`): a delivery to staging under way, a release staging holds that the next step hasn't taken (`stagingHold`, mapped from its data, never its words), which from the `hub` delivery that carried AFK-12235's change at 20:00 UTC on 30 Nov 2026 reads `soaking-again`, with the re-soak's start, while afk soaks it again after a spell crossed its targets (`heldRelease` in `versions-read.ts`), or the ops manager's release hold with its own why, read in a keep of its own refreshed at most once a minute (`NEXT_HOLD_MS`) and absent while its first reading is under way. From that delivery, each group carries the todos of its newest moving version, its first 8 newest first (`RELEASE_TODOS_LISTED`: ref, title, kind, landed commit and time), which the list's keep watches by their refs alone (its `still`). From that delivery, `?versions=1&todos=<key>` answers one version's todos, or a next release's, from the landings the kept list holds, with one read of the store and no git (`releaseTodosNow`), and `?versions=1&v=<commit>` names the release the commit resolves to (`opened`, `resolveCommit`): a version's own commit, a delivery's version that carried one, a commit on main between two versions (the newer carried it, and the landing whose commit it is is `marked`), or one newer than the newest version (the next release), with every todo it carries and the page cut to hold it; a commit that is none of these is a 404. A version of the train's group, its todos and a release `?v=` opens in it reach only an Admin at All clients.
Until 05:47 UTC on 2 Dec 2026 (AFK-12340), a version opened (`?v=<commit>`, which Overview's
Releases card lines and Deployments' place panel link to) lay over the table's
right side at desk and opened as a sheet on a phone: where it was on each rung;
the gates of its move as Releases' places read judged them, with Override, and
the move sheet (AFK-6197); what changed where; the todos it carried; and the
journeys their criteria named. On a phone each version was a card with its
rungs as a strip.
From the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026 (AFK-11921's design
ef4ec0e8), each release is a row that opens in place, a card on a phone, by a
button with `aria-expanded` and no label, named by what it shows, each place's
cell at the desk ending with hidden words naming its place; the drawer, its
phone sheet, `keptVersionDetail`, `readVersionDetail` and `VersionDetail` are
gone, and `?version=` answers 404 for a tab on the release before, its drawer
open, until a release has served the page with no drawer, and *What changes where* and *Journeys* with them.
With no `?v=`, only each group's newest release still moving opens. Under the
All chip each group leads with its next release, on `bg-secondary`, where it
holds a todo, its count can't be read, or a train build is building or failed:
its newest build under its name (a failed one in the destructive tone, and,
open, leading with why), and its Staging cell *Not yet* over what holds staging,
worded from `next.hold` (free: takes the newest build next; a delivery under
way; held by a release: takes the newest build once ⟨the next rung⟩ takes it,
or staging refuses it, with the re-soak's start while afk soaks it again; the
ops manager's release hold in its own words). The desk table has a column for
the release (its build time under its name), its todos, and each rung where the
product has a place, and no Built or *Where it stands* column; the Released chip
shows only where a place takes a release. A place's cell says when the place
took it, or why it refused it, rolled it back or waits, *Refused* for every
refused, declined or failed delivery (a failed one's line reads *its delivery
failed: …*), and names no release that replaced it. On a phone a card shows its
places as a strip and a line only where a place waits, refused it or rolled it
back. An open release lists its todos newest first, 8 at the desk and 5 on a
phone, then *Show all N*, which reads the rest through `?versions=1&todos=<key>`
(*Reading all N…* meanwhile); a row opened by a press reads *Reading its
todos…* until they land, and *Its todos couldn't be read. …* where that read
fails. It says what a place that took or waits to take it takes with it, from
`alsoTakes`. Opened, a refused or rolled-back release leads with why and the
release that place took next, and a release a place never ran while a newer one
ran there says so on the right. A release a place waits to take shows *Gates for
⟨rung⟩* from the moment it opens, each gate as Releases' places read gives it,
with Override and *Each gate, what it carries and what waits on it*, which opens
the move sheet; a refused one shows them only once that read finds a move of it
still waiting. The page asks the places read only while such a release is open.
A `?v=` link opens only the release `?versions=1&v=` resolves its commit to and
scrolls it into view, with a `role="status"` line above the list for a commit
between two releases (its todo marked with the commit) or newer than the
newest, and for a commit the list can't place, which leaves the address once
the list loads; from then on, opening a release puts its commit in `?v=` and
closing it drops it, by `router.replace`. The list's refreshing word sits in the
page header's line and the gates' beside their heading. Every word on Releases
that named a version names a release.
One read,
`versions-read.ts` (`/api/products/<id>/releases?versions=1`, and, until the
`hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, `?version=<commit>` for one
opened), builds the page with `versions.ts`. It is
kept in `releases-kept.ts`, read again when a repo's main moves or what it
took from a table moves, as a cheap stamp of the product's own rows reads it
(`versionsStamps`), so a write on another product or to a row no version shows
leaves it standing; a look that finds it held waits `KEPT_WAIT_MS` for a fresh
one, and only a look that finds none waits up to 3 s. It reads of each delivery
only what a version row shows (`versionDeliveriesOf`: no change set, text or
evidence), every delivery and build since the window's first day and at least
each target's newest 100 deliveries and the newest 20 builds whatever their
age, with each repo's main walked by its first parents back to the day the
oldest version's landings are read from (`versionsSince`, AFK-8984), of each landing its ref, repo, landed commit and end, and the pins
it lacks by one `git cat-file --batch` a repo (`pinsAt`), each repo's bare copy
readied once a read (AFK-6186). A waiting rung names what it waits on from the records that hold each wait (`waitOf`, AFK-9690): a role's open verdict, a Delivery stored in a person's Inbox or a widen's amendment, or afk's promotion held for a person until the ops manager asks for approval (`isHeldPromotion`, the predicate its confirm wake reads too), so the read also takes the product's open verdicts (`seenDeliveryVerdicts`) and its stored Deliveries (`delivery-cards.ts`), and both join its stamps. Each git answer it makes is kept by its
commits, so a look forks none (rule 2.14). The release train's group and its versions reach
only an Admin at All clients (`versionsSeenBy`). At a client
(`/c/<client>/releases`) and at All clients (`/releases`) the page is a row per
product the person reaches, at its newest moving version, else its newest, with
its rungs and a line on how many more are moving and how many were refused or
rolled back in the last day, opening that product's Releases at that version; a
product whose targets declare no place says so (`versions-across.ts`,
`/api/releases`, cut to the person's products before any is read). From the
`hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, those rows have no Built column,
show a rung's column only where a product in scope has a place on it, head the
release column *Release* and keep *Where it stands*, and their lines name
releases (*No releases: none of its delivery targets declares a place*, *Its
releases are still being read*).

Releases' places, the read that came before versions, still serve the move
sheet, Overview's Releases card and a todo's journey
(`/api/products/<id>/releases`, `releases-read.ts`). Its rows are a product's
delivery chains and its targets in no chain, or the product itself where it
has neither. Its places are the workshop, then each step. Each row carries its
own repo, the repos it takes through a pin or as images, and its places by name
(AFK-2012). Whether a place carries a commit is one
read, `placeCarries` (`place-carries.ts`), which the delivery waits and the move
sheet ask. A todo's journey reads the same answer from a keep instead
(`carries-kept.ts`, AFK-10005): what each place's version carries, read off
the look after each reading of Releases, so its look forks nothing. Between two places
sits the next version and its gates, met, under way, not yet, or waiting on a
person; a gate on a stored card links to it in the Inbox. A version opened on
Releases (from the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, an open
release's gates) opens its move in a sheet (AFK-1660, `readMove`, `MoveSheet.tsx`,
`/api/products/<id>/releases/move?row=&index=`): its gates as evidence lines,
as Releases' own kept reading judges them, the reading the Override route
and Install now judge by (`stepRead`, AFK-7251), with the `shown on ⟨staging⟩`
line the delivery recorded, where it recorded one, in place of the kept one
(`withStagingProof`, AFK-9439), and as its delivery recorded them only where the step couldn't be judged, its target is in no chain or the
reading is still on its way, which it then says, each with
Override where the line is unmet and overridable and a delivery is there to take it. That delivery is the newest of
the version since the place's last delivered one, evaluated or refused, since a
confirming call refusing an unmet soak is the usual moment to override (AFK-1725); what waits on it, the
todos whose delivery wait (AFK-1650) names that target and a commit the version
carries, and the App Store build a floor gate is held against; and the commits
it carries since what the place runs, each saying how it is verified, as the
version panel lists them (`commitRangeEvidence`), the whole range however long, kept by its commits and what it read of the store (`keptCommitRangeEvidence`, AFK-2331). The sheet takes its row
from the reading Releases keeps (`standing` in `releases-kept.ts`) and waits on
no slow reading longer than a look at Releases does: a gate or commit list
still on its way is marked "reading gates…", and the nudge that lands it
fills the sheet in (AFK-4290). afk's own read leads
with its release row. Its last gate is drawn once the release is prepared and
never marked as yours (AFK-5520): "a Production approver's Install now", or
"afk delivers it once its gates are met" where the hub's line names afk
(AFK-9440). It is the version pop-out's own Install now. Before anything is
prepared it reads "the ops manager prepares it and puts it on staging", or
"afk prepares it" where afk prepares (AFK-9441); the version panel on Releases shows the gate and leaves the press
to the pop-out. A version that waits only because the place before has moved on, with no
delivery of it evaluated, running or refused, is `unasked`: it shows its gates
but isn't on its way (AFK-1803). One read, `releases-read.ts`, writes nothing.
It takes each product, its targets, chains, open stored questions and Ops policy
from reads across every product, each one statement kept until its table is
written, so a look across products sends each once, and their rows outside a
person's sight are cut before anything reaches the answer. The policies' read
keeps each policy's parse by id and `updated_at`, and reads only the text of a
policy whose `updated_at` moved (`opsPolicyReadings`, AFK-2129). Its slow parts (each
gate's `judgeChain`, Install now's evidence, health URLs, App Store Connect) are
kept in `releases-kept.ts` (AFK-1672): a reading stands while what it read of the
store reads the same (`judgementReads`, `releaseEvidenceReads`, both reading a
range's landings and verdicts through `rangeReads`, which since the `hub` delivery
that carried AFK-10413's change at 17:52 UTC on 26 Nov 2026 reads the commits afk didn't land too). A judgement stands no
longer than its evidence says by the clock (`standsMs`: a minute where a soak,
watch, window, tool, targets or floor gate counts time, sooner at a soak's or
watch's end or a window's opening) and 15 minutes at most (`KEPT_MAX_MS`), a
minute where it couldn't be judged; Releases whole stands as long as the
readings it holds, 15 minutes at most (AFK-3027). Each of its rows is a reading
of its own that Releases holds (`release-path:`, `keptPathRow`, AFK-6102), made
of the judgements it holds, keyed by all that Releases' read hands it (its
path, the schedule, the Deliveries waiting in the Inbox for its targets, and
the environment and main of the workshop it starts from), each key replacing the one before it in the row's
`slot`, and watching its own targets' deliveries, so a change on one target reads again only the rows that take
it, and a press never reads a row's superseded reading. Of the environments it holds
only what its rows show, each one's name, whether it was ever deployed, and its
deploy's commit and time (`releasesBeside`), so a deploy's step, a ready count
or the health moving drops nothing, and each look lays the environments as it
read them onto the places that show them (`withEnvironments`, AFK-3922). On a
hub, afk's own release row is a reading of its own beside it (`release-row:`):
the train's builds and prepared delivery (`hubReleaseRow`), the hub's
last delivery, the move onto the hub, the cells' rows and, from the `hub` delivery that carried AFK-12419's change at 08:05 UTC on 2 Dec 2026, a place for each registry target after the hub in its chain, made of the
evidence and step readings it holds, and read afresh after a press on the
hub's step it holds. Each cell's state is read on the look, as this server last heard its
agent (`cellStateHeard`), so a standing look reads no statement. Health URLs and App Store
Connect stand 30 s. Install now's evidence is one reading, `keptReleaseEvidence` in
`release-evidence.ts`, which the version panel's `/api/release` shares too
(AFK-2109): its git is keyed by commits, so it stands up to 15 minutes while
the landings, verdicts and range reviews it read read the same, and a kept
look runs no git. A move's judgement keeps its gates' git answers between full
commits for good (`keptGit` in `delivery/git-kept.ts`, `buildPlaces` and
`declarationsAt` once a commit), so judging a version against the same prior
again forks nothing, and Releases judges one move at a time
(`JUDGED_AT_ONCE`), so a cold reading after a landing or a boot forks one
process at a time rather than every move's at once (AFK-10005). What each
place's version carries is read in a flight of its own beside it, one
process at a time too (`carries-kept.ts`). A look waits 300 ms for one on its way, then paints the older reading
marked "read 2m ago · refreshing", or "reading its gates…", and the server
nudges once the fresh one is in. Override judges its gate from the chain step's
kept reading that Install now refuses on (`keptStepLines` in `releases-read.ts`),
waiting 3 s for one on its way and refusing in words past that, so a line Install
now reads unmet is never refused as met; where that reading's read failed lately
with no good reading to answer for it, it refuses naming in seconds when afk reads
it again, as every reader of the judgement draws that failure (`Unread` from
`judgeMove`, `gatesUnread` on a move and Install now's waits, AFK-9207); the delivery's stored evidence decides only
where the step couldn't be judged or the target is in no chain (AFK-7175). It reads
the pressed version's judgement on its target afresh before it answers
(`stepTag`), then each reading made of it, the rows that take that target and
Releases above them, each once and nothing else (`refreshKept`, AFK-6102). **Plan**
(`/p/<product>/plan`, after Inbox in the sidebar at product scope, AFK-3592;
the Roadmap's page before it, AFK-1185, whose paths redirect there)
is where a product's items are placed: dragged between the order and *Not
placed yet*, iced and thawed, upkeep's share set. A row's right-click and its ⋯
show one menu (AFK-1510): a placed row moves to the top, up one, down one, to
the bottom or back to *Not placed yet*; a held one is placed at the top or the
end; an iced one thaws; an epic's row opens its epic; and either of the first
two ices. Up one and down one move a row past the row drawn beside it in its
band, *Your Plan* or *Proving* (AFK-6124). At the desk, cmd/ctrl-click toggles
a row and shift-click extends over the rows drawn between, within one section,
with a tick box ahead of the handle; a bar at the foot
offers that section's moves for the selection, a drag of a selected row carries
the selection as a block, and Esc clears it. Every move is one POST to
`/api/products/<id>/plan`, whose `place`, `unplace` and `ice` take a list
of rows, checked whole before anything is written and kept in their order
(`plan-route.ts`; the Roadmap's `/api/products/<id>/roadmap` went with
AFK-3828). A
todo of an unfolded row has its todo's own menu on a right-click, or a long
press on a phone, headed by its ref with Open first. A Viewer's menus hold
Open alone, and nothing selects. A row is its kind's mark (a milestone's Flag
and a journey's Route mark, each with its ref; an epic's pill; a person's lone
todo, its kind's glyph and ref), its title, which opens the item, its todos as
the progress bar the epic page draws (`TodosBar` in `PlanParts.tsx` over
`EpicBar`, AFK-6133): done green, under way on Activity mauve, not started grey,
then "N of M", N done and M done plus open, from the order's `RowCounts`, whose
`proofRunning` lets a proof on Activity count as under way. Upkeep's row and
Activity's Up next keep the todos by status in words (`StatusLine`: "31 done ·
2 running · 2 waiting · 3 proofs", a status with none left out). Then a done-by date (the day its bar ends, or
*Later*; upkeep's reads *Ongoing*) and its bar. Only the peach *Needs you*
pill and the product manager's moved-back line join it; there is no sub-line,
no cost and no run-out line. An item with nothing running or ready and only proofs left,
none of them needing open work outside the item,
drops to the *Proving* band at the foot, keeping its place in the order
(`RowBand`). A proof that needs open work under another row, as a milestone
placed below the epic holding its needs does, keeps the item Waiting (AFK-8579). One waiting on anything else stays at its place, its date muted,
its bar the outlined waiting mark, and what holds it on a second line of its
Todos, under the bar, cut at the cell's edge ("Needs AFK-… +N", or its first
todo's state) (AFK-4029, AFK-6133). *Not placed yet* and
*Iced* are folded below.
The chevron unfolds a row: its open todos are rows of the same table (AFK-1509,
`PlanTodo` in `plan-rows.ts`): kind mark, ref and title, the size chip before a state across
Todos and Done by, and an 8px bar
of its own from the schedule's `todos`, with its wait mark as its row's are
placed; a held or iced row's todos draw none. The state says why it is where it
is, in this order: *Working*, *Needs you* (an ask in its epic reads "Yours, in
your Inbox since Sat"), its Do *Resting until Tue 08:40*, *Waits on* another
todo, or else Activity's word for its card with the rest's line on hover,
*Stopped*, *Queued, starts 18:48*, *Being checked for readiness*, *Waits until
21 Oct*, *Needs* (the first two linked). The schedule counts no cell's room
queue, so while a cell placed by Kubernetes holds the product's next start for
room (its `roomHold` on the chrome's status), that queued todo reads *Queued,
waiting for room in ⟨cell⟩, 2 ahead* and every later queued todo of the product
*Queued, after room frees in ⟨cell⟩*, with no start time (AFK-6585), and the Plan step on the todo's own pane says the same (AFK-7962). Plan's chart outlines those todos' bars, and the bars of rows not yet begun, as waits rather than marking the schedule's starts (AFK-8086). On a product that checks readiness, a
placed todo the ops manager hasn't checked takes no turn in the sweep
(AFK-1421), so the schedule gives it no start either: it sits outside the order
as a wait does, its mark under Later, and what needs it waits too (AFK-1563). *Show N done* at its foot lists its done
todos newest first; upkeep's counts the last 7 days. The page and Up next read Plan's
answer with `?rows=folded` (AFK-4525), which gives each row and upkeep what
it draws folded, with no open todos (a row carries `todosEndH`, the last
dated end of its todos, for the chart's axis, and upkeep `stopped`, the refs
Lift N stops lifts), and each fold only its count (`doneCount`). A row that
unfolds, upkeep's on a phone included, fetches its open todos from
`/api/products/[id]/plan/todos?row=<key>` (with `&pace=` at a tried pace),
again whenever the answer's `readAt` moves, and an opened fold fetches its
done todos from `/api/products/[id]/plan/done?row=` (AFK-3814). A client
asking `?rows=lean`, as a tab on the build before does, is sent each row's
open todos; one asking for neither is sent every row's `done` whole too. That is the desk's; below
`lg` Plan is a phone's list (AFK-3148, AFK-3592): each row its handle, its
mark and title, its done-by date and its todos as a progress bar with "N of M"
(upkeep's row keeps its todos by status in words, AFK-6133), what a waiting row waits on beneath, a peach
*Needs you:* line, and a ⋯ whose menu a long press opens too, with a tap
opening the item, and no chart, key, cell, costs or
unfolding. Each row is one bar
on a chart a week wide, facing forward from now, with Later beyond; the toolbar
names the cell its work runs in and how many Dos it runs at once, linking to
Settings › Cells. The bars run within the cell's slots and at the product's **pace**: dollars a day, chosen in the
pace popover on Plan's toolbar, whose what-if redraws the bars at a tried
pace and changes nothing until *Use* (AFK-1187). It counts over any seven days (AFK-3595): the last 7 days against a week at the pace, split into Dos and Verify, explorations and roles, and what is left; the account's week; and a stepper listing the rows whose done-by date a tried pace moves. From the `hub` delivery that carried AFK-11299's change at 08:12 UTC on 30 Nov 2026, the stepper's Lower reaches $0 a day, which holds every new start, an incident's included, and leaves running Dos alone: the stepper reads *$0 a day*, never *No pace*, which is a product nothing holds, the popover says so in place of the moved dates and of any limit line, and once $0 is chosen the Pace button reads *Dos held*. With no pace
chosen, the chart reads the rate over the last 7 days and nothing holds the product; a
chosen one holds its new starts to it, upkeep takes its share of the starts (AFK-1325), and an
incident may spend past it up to 15% of its week
([ADR 0084](adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)). What starts next, at
every scope, is **Up next**, Activity's first column (AFK-3593): the head of
the sweep's own order across the scope's products, leaving out what a need, a
readiness check or a failed start's back-off holds, as many cards as the slots
of every cell those products run in, plus two. Every move is Plan's. A
selected card shows *In your Plan*, *Starts* and *Held by*, and the item's
todos in Plan's words, and its pane's primary press is Start now. A todo held
on the user (an ask, or a trust todo's amendment) is not in the order but in
the Inbox. Backlog, which drew the whole order before, was retired by AFK-3593,
and its paths redirect to Activity at the same scope. The **Inbox**
(`/inbox`, AFK-685), first in the sidebar and the phone's tab bar, is
everything that needs the user, at the switcher's scope: open asks, stored
questions answered in place, pending Ops policy amendments, stuck sessions
and a ready kick-off. Since AFK-760 it reads like mail: one list, newest first,
each row From · Subject · Time, with one row per asker (a Do's questions are
one row with a count), bold with a dot until opened. Since AFK-1040 it addresses people
([ADR 0078](adr/0078-work-has-an-owner-and-each-inbox-item-names-who-it-waits-on.md)).

- Each item names who it waits on: its work's owner, everyone who steers at its scope while the work is unowned, the scope's Admins for an ask, or an approver group. Since 19:41 UTC on 15 Dec 2026 (AFK-13838), an ask owned by an Admin there goes to them alone, and a product's default owner owns its agents' work. An approver group nobody at the scope holds reaches the scope's Admins instead, flagged "No ⟨group⟩ at ⟨scope⟩ · add one on People", who see it but may not answer it (AFK-2912).
- An approval is its approver group's alone, checked when pressed, and goes ahead once its *Approvals needed* different people have approved; one Decline settles it. Lowering a number, and *Roles from ⟨provider⟩ only*, are held settings: Inbox items for the Guardrail approvers but the asker. **Audit**, a page at every scope beside Spend and Metrics, lists every decision a person made, as what and from where, with CSV and JSON Export ([ADR 0079](adr/0079-approvals-name-who-may-give-them-approver-groups-checked-at-answer-time-and-approvals-needed-per-group.md)).
- Since 19:41 UTC on 15 Dec 2026 (AFK-13843), three tabs and History (ADR 0078):
  - *Yours*, the default, is what is assigned to them, theirs to own or theirs alone.
  - *Unclaimed* is what they share, with nobody assigned.
  - *Others'* is someone else's, or not addressed to them, read-only.
  - Each row says who it waits on.
- An item leaves when it stops waiting on them, whoever settled it, but never while it is open in the pane. A session you opened from the Inbox stays there while it waits on you, whoever started the turn, and Explorations' count leaves it out.
- *History* keeps every stay an item made for good, newest first by when it left. It says how it settled and names who acted ("Answered by Sam Okafor (Sans)", "by you" to them, "Closed by afk ops manager"), and opens its pane read-only.
- On the dev server its one person is every item's only addressee, so everything is Yours. A *History* row is two lines at every width, not
columns (AFK-904): From and time, then the whole subject and how it
settled, which takes a line of its own where it can't sit beside the
subject; there is no snippet. A *Needs you* row is two lines on desktop too
(AFK-942): the kind, From, the chips and the time, then the whole subject,
wrapping, and the grey snippet, which gives way first; neither tab has a
column header, and a phone's *Needs you* row keeps three lines. *History* is a page at a time off `inbox_stays`. A todo records
who closed it (`todos.closed_by`: `user`, `check`, or the closing session).
Each row is dated by
when it arrived, a stuck one by when it got stuck, and a stuck one joins
only once it has stayed stuck for two minutes (AFK-791). Since AFK-763 a
question's or a stuck item's pane is the asking session itself, scrolled to
its stored card, which is answered there as on the session page. Where the
session also has a live question out with an origin or a role, the panel
draws the stored card first and open and folds the live one to its line under
it (AFK-1283), wherever the panel is opened: the Inbox pane, Activity,
Explorations and the session page (AFK-1564); on a phone
an item opens full screen with a back arrow. Install is not in
it: Settings and the version pill show a release waiting. Its count, of what is
addressed to the reader and assigned to nobody else, is the only badge for what needs them. A todo is open
or closed. The
one edge between todos is that one needs another done before it can be started
([ADR 0019](adr/0019-a-todo-can-need-another-and-start-is-held-back-until-it-is-done.md)). What the model deliberately does *not* contain is as
load-bearing as what it does — see
[Entity model](architecture/entities/what-is-deliberately-absent-from-the-entity-model.md).

## What a session is

A session attaches at exactly one altitude — a client, a product, or a todo —
and the attachment decides its working directory, its tools and its skills. A
todo session also carries a **mode**: the job it was started for. There is one,
Do, which grills, lands code and closes the todo — it is what Start runs. The
line's four modes and todo Chat are retired (AFK-154, AFK-661): their stored
sessions still open and read as what they were, and nothing starts or resumes
one.

Every word the platform speaks to an agent at session start is built in
`src/lib/preambles.ts`, one builder per altitude (the go-ahead check's in `go-ahead-check.ts`). See
[Session lifecycle](architecture/sessions/lifecycle/the-briefing-where-the-doctrine-lives.md).

## Documents

Documents live in the database, never on disk, and hang off exactly one of the
three altitudes, because an artefact lives once at the altitude of its natural
scope. A **product's** tree is canonical for that codebase: what is written
there is safe to believe. Reads and writes both reach the whole store — nothing
refuses an altitude. See
[Document scope and reach](architecture/document-scope-and-reach.md).

## Core principles

**Reduce friction, not control.** afk automates the repetitive parts of getting
work done and keeps the human on every consequential decision. A session grills
before it builds and stops on a question it cannot settle.

**Durable over disposable.** Knowledge worth keeping is written here, not left
in transcripts. Unfinished intent lives on the todo list and nowhere else —
never a `TODO.md`, never a code comment.

**Small pieces, honestly named.** Each component does one thing and is named for
what it does. When something outgrows its name it gets split or renamed rather
than quietly overloaded.

**Safe to change while it runs.** afk is never finished, and a change only has
to be better than what it replaces, so changes land continuously and reach the
real board when the user installs them. Stable means safe to change while the
line runs: a session lives in a runner outside the server, so a release does
not stop work in flight
([ADR 0054](adr/0054-a-session-runs-in-a-runner-outside-the-server-and-a-restarted-server-adopts-it.md)). The dev server has
one person; on a hub, people sign in through its front door, each with roles
at a scope ([ADR 0055](adr/0055-one-sign-in-gate-decides-who-every-request-is.md),
[ADR 0075](adr/0075-a-person-is-an-issuer-and-a-subject-read-from-a-verified-id-token.md),
[ADR 0076](adr/0076-roles-at-a-scope-come-from-the-chart-provider-groups-or-role-grants-and-provider-roles-are-worked-out-live.md),
[ADR 0077](adr/0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md)).

## Where to go next

- [Entity model](architecture/entity-model.md) — the entities, and
  the absences.
- [Session lifecycle](architecture/sessions/session-lifecycle.md) — a session's
  states, a todo's one job, and where the briefings are written.
- [Document scope and reach](architecture/document-scope-and-reach.md) — which
  documents a session may read and write, and where a new one belongs.
- [Writing for agents](architecture/writing-for-agents-how-preambles-and-skills-are-written.md) — the standard
  the preambles and skills are held to.
- [Design system](architecture/design-system.md) — the token
  vocabulary and the local divergences from upstream shadcn.
- [Working in an isolated checkout](architecture/working-in-an-isolated-checkout.md) —
  read this before working the codebase; it is what it costs to get a working
  copy of your own.
- [The Postgres store](architecture/the-postgres-store.md) — the store:
  its connection, its migrations, the PGlite stores the suite and scratch
  servers run on, and the races Postgres makes live.
- [Releasing afk](architecture/releasing-afk.md) — how the deployed
  instance checks origin, installs itself, and shows its version.
- Moving afk to another Mac — the
  cut-over, and what the copy leaves broken on the new Mac.
- [The Mac service](architecture/the-mac-service.md) — the Mac pool:
  joining a Mac, builds at a commit, simulator and printer leases, slots and the queue.
- [OpenBao](architecture/openbao.md) — afk's secret store:
  the five kinds, credentials as references, a session's own token, the
  unsealer, snapshots and the break-glass kit.
- [Push notifications](architecture/push-notifications.md) and
  [VSCode chat parity](architecture/vscode-chat-parity.md) — the two
  surfaces with a document of their own.

The repo's own `README.md` covers running it, the database, the test suite and
the release path; `docs/INSTALL.md` and `docs/PROVIDERS.md`
are written in the repo for its public readers. This tree's documents about the
code are exported to the repo's `docs/store/` by the `export_docs` harness tool
(`src/lib/docs-export.ts`, AFK-1194), each headed as copied by afk's lander
from afk's document store, under an index that names the product they belong
to (AFK-9814): the store stays canonical. The lander's sweep keeps main's copy in step: every ten minutes it
exports the store into each repo whose main carries `docs/store/` and lands any
change as afk's own docs-only landing (`syncDocsStore` in `lander.ts`,
AFK-1463), so sessions don't re-export. The tool writes a current copy into a
session's own clone. It reads the store as the session, so it works on a
hub, where its runner writes the files the answer hands back; `scripts/export-docs.mjs`
is the same export over HTTP for a board that answers without a sign-in. `src/lib/domain/` holds every entity as a typed interface, one slice per area, with
the reasoning for each field beside it (the barrel `domain.ts` that re-exported the slices was retired by AFK-5230). It also holds the payload types the
routes answer with, but no prose an agent reads, and imports none. The words of
the platform's wakes that `domain.ts` once held (`wakePrompt` and the `*_TASK`, `*_RULE` and `*_PROMPT`
constants) are `src/lib/wakes.ts`'s (AFK-1100), where each fixed task is
declared through `defineWake`, which registers it for `isPlatformPrompt`. Every
platform turn is written there or in `preambles.ts` (AFK-1635), apart from the
guardrail file's (`guardrails/hold.ts`).
`sendPlatformMessage` and `wakeRole` take only a `PlatformText`, which no other
module mints. [Writing for agents](architecture/writing-for-agents-how-preambles-and-skills-are-written.md) says how the corpus reads them.
What a session hears at its start is built in `src/lib/preambles.ts`, and so are many messages it is sent later, `routedQuestionsMessage` and `sinceWrittenNote` among them.
