<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: epic, exploration and todo panes, washes, Mermaid and radii" (2b25f831-9063-4e75-a74e-c104e5eba84c); change it there. -->

# Design system: epic, exploration and todo panes, washes, Mermaid and radii

### The epic container and pane

In the Todos pane's Open half an epic with an open member there is an
`EpicContainer` (AFK-208): `bg-card` with the row's border and radius, at the
place of its newest filed member, its members inside, newest filed first, as ordinary rows with
no pill line. The head is three lines: the title, a band of pill · `RefChip`
with an `icon-xs` twisty at the far end (pulled back into the band with
negative margin so a phone's 44pt target adds no height), and the progress
line (`epicProgressLine` in `epic-progress.ts`: `1 of 5 done · 1 in flight ·
1 document`, then `· on <product>` where the home is elsewhere; it was the
yield line until AFK-228, since an exploration yields and an epic does not). A press on the
head selects it, which is its border; the twisty only folds, remembered per
epic under `afk:epics-collapsed` as the nav rail's twisties are, and forced
open while a member is named in the path. Filters apply to members, and a
container with none matching is not drawn.

**Todos** (AFK-833) is `/p/<product-slug>/todos`, the list beside the
detail, and `/p/<product-slug>/todos/<ref>` with one selected. The screen
is the route's layout (`TodosScreen`), so selecting writes the ref into the
path through history (`useTodoPath`) without remounting the list. Nothing
sits beside the detail: a session opens on its own page. Under the
Open · Icebox · Scheduled · Closed strip is the search box
(`SearchBox`, placeholder *Search titles, bodies*, in `?q=`) beside the
`TodoFilter`, which gains an Epic section first (each epic's pill, then *Not
in an epic*, in `?epics=`, since `?epic=` is the pane's), then Kind and
Created by. The search matches ref, title and body on the server, in every
half. Each row is a stretched link to `/todos/<ref>` (an `absolute inset-0`
anchor, with the epic pill raised above it, so no link holds another control;
the kind's mark, no control since AFK-3404, sits under the link with the
rest of the row since AFK-3243): a plain click selects in place, and
⌘-click or a middle click opens the todo alone. The pane's key (`RefChip` with `href`)
and a `Maximize2` icon button beside the actions open it alone too, in this tab (AFK-3735); the
icon is desk-only. A chip inside a row stays text (AFK-80).

**Rows elsewhere are links too** (AFK-835). An Activity card is the same
stretched link to `/todos/<ref>`, with its epic pill and *In your Inbox*
link raised above it. An exploration row is a stretched link to
`/sessions/<id>`, with the product links it yielded raised above it. An Inbox
row's press is an `<a>` to its source's own page (`inboxItemHref`): a
question goes to its asker's `/sessions/<id>`, a stuck item to its session
(or its todo where a parked Do has none), an ask to its todo, an amendment
to its trust todo (or the Ops manager page without one), and a ready kick-off
to the product manager page. A row with no page stays a button. On each, a plain
click selects in place (`plainClick`), and ⌘-click or a middle click is left
to the link. An Up next card is the same stretched link to `/todos/<ref>`, named
`<ref> <title>`, and the card's words take no pointer events (AFK-3593, as
Backlog's row was from AFK-2058 until it retired). Row links are plain
anchors rather than Next's `<Link>`, so a windowed list prefetches nothing as
it scrolls.

**An open ask's pane** (`AskPane.tsx` in `TodoDetail`, AFK-684; its outcomes
AFK-864) leads with its numbered steps and the *Done when* line, and its
outcomes sit in one row under that line, never in the header, which keeps
only `⋯`. From the `hub` delivery that carried afk e549ce707 at 12:12 UTC on 26 Nov 2026, an open ask carrying a click op draws `ClickOpPane.tsx` instead ([An ask is steps, and Done runs its check](../sessions/lifecycle/an-ask-is-steps-and-done-runs-its-check.md), AFK-10219). In order: **Done**, the one filled button (`bg-primary-soft`), left
out on a paste ask, whose *Save* closes it (from the `hub` delivery that carried
AFK-10867's change at 16:58 UTC on 27 Nov 2026, only on an ask whose step saves a key no probe checks,
since a plain slot then reads as a text field and keeps Done); then outline buttons for **Can't
do this…**, **Send as work…** and **Won't do…** (the button in its form reads
*Send as work*, busy *Sending as work…*, so *Hand back* names only Screens'
release of control, AFK-10219). Each of the three
takes a reason. In the pane the reason opens inline under the row, in a
`bg-background` box with a textarea, the line saying what happens on send,
Cancel and the send button (`destructive` for Won't do). From `⋯` the same form (`AskReasonForm`) sits in a popover anchored where
the `⋯` was. Their words live once, in `ask-reasons.ts`. Done's finding
(`AskFindingBanner`, *Not there yet* or *Close anyway*) sits just above the
row, where Done was pressed; from the `hub` delivery that carried AFK-11246's change at 08:12 UTC on 30 Nov 2026, a Done afk refused or never got reads there as *Couldn't close it: …*, `role="alert"`, with no Close anyway. A sent-back ask drops *Can't do this…*, its chip
reads *Ask · sent back*, and under the byline an info-register line reads
*Sent back to the ops manager <time>: <reason>. It comes back to your Inbox
once the ops manager rewrites the steps.* (`AskSentBackLine`). On a click op the chip reads *Click op · <platform> · sent back* and the line ends *rewrites the click op* (AFK-10219). From the `hub` delivery that carried AFK-10869's change at 08:12 UTC on 30 Nov 2026, *Can't do this…*'s form (`SendBackForm`, in `AskReasonForm.tsx` beside the other two) holds *At step*, a `Select` of every step by its number and first words, starting at the step you're on; *What happened*, the reason's textarea; and *What it printed, if anything*, a textarea in the code face (`font-mono text-xs`, three to eight lines tall) with its line count under it and, past the 64 KB cap, its refusal under that before anything is sent, the box's placeholder, count and refusal worded in `AskReasonForm.tsx` itself. The sent-back line then reads *Sent back to the ops manager <time>, at step 3: <reason>. It comes back to your Inbox once the ops manager rewrites the steps.*, adds *What it printed went with it: 41 lines.* where a paste went back with it, and sets what afk took out on a `text-warning` line under it (*afk took out 1 secret before sending: …*); the step it went back at wears the warning circle (`border-warning bg-warning-soft`) in place of the ring on the step you're on, with *Sent back here · <reason>* under its words. On a phone the row wraps,
and its buttons and the form's are 44px tall (`max-sm:min-h-11`).

**A todo on its own** is `/todos/<ref>` (`TodoAlone`), with the sidebar scoped to
its product. Since AFK-3451 it draws no card, as AFK-3411's ref pages design
draws it. `TodoDetail` takes `page`, a function it hands its parts
(`TodoPageParts`: actions, head, main, side), and the panes beside lists pass
none and draw the card as before. The ref shows once, in `PageHeader`'s title
with its mark. *Show in Todos* and the todo's acts (Verify · round N ›,
Reopen, In flight ›, Place or Start, `⋯`) are its `controls`: in the header
at `lg`, on the controls row below it, where *Show in Todos* is a glyph in
`actions`. The key `RefChip` and the open-alone button are the pane's only.
The main column (`RefColumns`, which an epic's page shares) is an
`<article>` at most 760px wide (`max-w-190`), centred. It holds the pill line (`TodoPills`, then the ask's
wall chip, the incident badge and the iced badge, with no milestone badge),
the title as an `h2` at `text-xl font-medium`, and the **byline**
(`Byline`): *Filed by* the filer (`filerOf` in `journey-steps.ts`, a
session's ref as the prose pill, `FilerMark`, linked), when, and `edited
<relative>`. Then the head's lines (incident, the milestone's line,
scheduled, wait, an ask's sent-back line) and the journey line with its Filed
step at its time alone (`filedAtOnly`). A trust todo's hold line leads its
pill line. Then what the thing is made of, before the body and Done when
(AFK-3452): an open ask's steps, *Done when* and outcomes; a trust todo's
amendment (the `lead` TodoAlone hands `TodoDetail`), drawn by the Inbox
pane's own `AmendmentLoaded` through `AmendmentRead` with `ApprovalLines`,
the amendment its newest Inbox stay names (`holdInboxOf`, on the pane read as
`holdInbox`), without its why, which is the body; a settled one is drawn read
only, the stay's *how it settled* in place of Accept, Decline… and Change
it…; and a milestone's *Where it stands* (`WhereItStands` with `part="stands"`)
then its Needs, open first and the done folded behind *Show N done*
(`Section`'s `fold`). No hold offers Place. The side column is an
`<aside>` named *About <ref>*, `bg-card` behind a left rule. It holds
**Details**, a `dl` of Owner, Closed (`Done · <when>`), Waiting since (an open
ask, or a trust todo's open Inbox stay), Amends (a trust todo's document) and
Spend (`SpendLine` with `term`), then the foot's sections in the pane's
order, each only where it holds something: on any hold *Needed by* reads
*Unblocks*, an open ask's page reads *Behind it* as the Inbox pane does, and
on a milestone *Joined in the last 7 days* (`part="joined"`, its rows stacked)
takes Needs' place. Both scrollers are `ScrollRegion`s. A container query on the
page (`@container`, `@min-[64rem]`, `@min-[88rem]`) sets the side column
beside the main column at 340px, and at 420px from 88rem, each scrolling
alone. Narrower, it follows the main column, and the page scrolls once.
`?doc=` opens an attachment there. An exploration's ref still resolves
onward, to where its session lives; an epic's ref draws the epic's own page,
below.

**An epic on its own** is `/todos/<ref>` too (`EpicAlone`, AFK-3453), where
every link to an epic goes (`epicHref`, prose, the hover card, a todo's Epic
row, Plan), with the sidebar scoped to its home product. It is laid out as a
todo's page, on `RefColumns` with `wide`, so its main column is at most 860px
(`max-w-215`) for the Todos table. `EpicPane` takes `page` as `TodoDetail`
does and hands it its parts (`EpicPageParts`). The header holds the epic's
tile and ref, then *Show in Todos*, Place (its words and menu as in the pane)
and the `⋯`. The main column holds the pill (`EpicLabelEditor`), the title as
an `h2` at `text-xl font-medium`, the byline (*Created by* the drawing
session's prose pill, then when, by `journeyWhen`; *Created <when>* where no
session is recorded), the progress line, then the body, the acceptance
criteria and **Todos** as `YieldTable`, which reaches its grid at that width.
The side column, *About <ref>*, holds **Progress** (`EpicBar`, done green, in
flight mauve, open grey, as Explorations' Details draws it, and
`epicCountsLine`: `0 of 8 done · 1 in flight · 7 open`), **Details** (Home,
Created, and Spend by `SpendLine` with `term`) and **Drawn by**. *Show in
Todos* goes to the home product's Todos with `?epic=`, and so does the back
when the page was arrived at cold, reading *‹ Todos*. Inside Todos and
Backlog an epic's pill still opens its pane in place, below.

**A ref's page on a phone** (AFK-3454, AFK-3411's plan, Decided 4) is a
summary, `RefSummary`, in place of `RefColumns` below `lg` (`useBelowLg`).
`TodoPageParts` and `EpicPageParts` carry `phone`: the head without its path,
what a person acts on (`lead`: an ask's steps, *Done when* and outcomes, a
trust todo's amendment with its answers, a milestone's *Where it stands*),
the rows, and each section's content, cut from the pieces the desk draws. The
rows sit in `SummaryGroup` cards (`bg-card`, the row's border and radius,
divided by rules). Each `SummaryRow` is at least 48pt, `text-base`, with its
label at the left, its value muted at the right and a `ChevronRight` where it
opens something. A todo's first group is Path (the step it is at,
`TodoJourney` with `now`), Description (*Why* on an ask, its first two lines
clamped) and Done when (its count). The second is Epic (its tile and `N of M
done`, opening the epic's page), Needs (or *Needed by*, or *Unblocks* on a
hold, `N · needed by M` where it has both), Mentioned in, Work (what it has
cost, `1 Do · $3.40`, else its count), Attachments (documents and designs
together), and two facts with no chevron: Amends on a trust todo, and Owner
with its *Change…* (from the `hub` delivery that carried AFK-13841's change at 19:41 UTC on 15 Dec 2026,
*Assign…*, for anyone who steers there). An epic's page leads with `EpicBar` and `epicCountsLine`,
then Description, Done when and Todos, then Drawn by (the one drawer's pill,
else the count) and Spend, a fact. A row draws only where it holds something.
Each opening row goes to `/todos/<ref>/<section>`, one of `REF_SECTIONS`
(`ref-sections.ts`). That page's header names the section, with the back
reading the ref, and draws the section's own content in a `ScrollRegion`:
the path as its bordered list of 44pt rows, a list as its `ReferenceRow`s,
an epic's todos as `YieldTable`'s stacked rows. Where the section holds
nothing, it reads *Nothing here yet.* At `lg` and up `DeskReplaces` swaps the
URL for `/todos/<ref>` without a history step.

`?epic=` puts `EpicPane` in the todo pane's place, on any product that holds
a member. Its head follows the todo pane's (AFK-228). The header row is the
epic's tile (`RefIcon`, from the colour the pane holds, AFK-1836) in the kind
glyph's 18px box, the `RefChip` with no icon of its own, and a `⋯` with Copy
link. Below it is the pill on a line of its own, whole
(`EpicLabelEditor` always draws it with `wrap-anywhere`), with the label
editor behind it. Then the title, read and never typed into, as a todo's is
(TODO-73), and
the byline, `created by <who> <when>` (`FiledBy` with `verb="created"`), then
`· on <home>` linked where the home is elsewhere. It reads plain `created …`
where no session is recorded. Under the byline, the **progress line** has a
line of its own in `text-xs text-foreground`: the done count in
`font-medium` and `N in flight` in `text-primary` (the working session's mauve),
worded by `epicProgressParts`; an epic owns no documents, so it counts none
(AFK-1318). Under it the **spend
line** (`SpendLine.tsx`, AFK-318): `$53.75 · 3 sessions`, dollars only since AFK-914, summed
over the members on whatever product plus any session at the epic's own
altitude, in `text-xs` with the dollars `font-mono` and the rest muted; absent
with nothing recorded. It reads `/api/epics/[id]/spend` itself, so the platform's
nudge moves it at each turn's end. **Todos** is `YieldTable` (`YieldTable.tsx`), once an exploration's yield on Activity. That table is its
own `@container` and becomes a grid only from `@2xl`, because the todo pane
is narrower than any viewport breakpoint says. **Drawn by** (AFK-1318, [ADR 0089](../../adr/0089-an-exploration-owns-what-it-drew-and-an-epic-is-an-ordering-label.md)) is each session that filed a member, first filer first: its ref's pill (`FilerMark`, the asterisk only where it has no ref) and its name in `text-sm`, linked into the session, then its plans as `AttachedDocs` (expanding in place in `?doc=`) and its plan designs as `AttachedDesigns`. A drawer on a product the reader can't see reads only "A session on a product you can't see". The epic's hover card ends the same progress line with `drawn by N sessions` (`drawnByPart`).

**The epic places its row from its header row** (AFK-256; AFK-1184, [ADR 0084](../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md)), before the `⋯`: Place's menu (`PlaceMenu`, AFK-3594) behind a filled `sm` button with `ListPlus`, reading `Place`, or `Place +M` where M needs outside the epic come along, listed under *Comes with it* with `PlaceNeedsList`; it pulses while the press is on its way, and reads *In your Plan* once the epic is placed. Since the `hub` delivery that carried AFK-12885's change at 16:07 UTC on 4 Dec 2026, `BlockPlaceButton` is gone and a need that takes a decision no longer disables `Place N +M`: the menu is drawn and can be pressed, and lists each such need apart, under *Needs a person's decision* with its word in `text-warning`, then the line *Placed, it starts once a person decides each need marked here; placing leaves them as they are.* (`PlaceComesGroups` in `PlaceButton.tsx`, which the todo pane's Place menu draws too). From the `hub` delivery that carried AFK-12976's change at 20:42 UTC on 4 Dec 2026, those words follow what the listed needs wait on (`placeWaits` in `place-waits.ts`): with a scheduled need beside one that takes a person's act, the label reads *Needs a person's decision, or a set day* and the line *Placed, it starts once a person decides each need marked here, and each scheduled one's day comes; placing leaves them as they are.*; with scheduled needs alone, *Comes back on the day set* and *Placed, it starts once each need marked here comes back on the day set for it, or a person surfaces it sooner; placing leaves them as they are.* The button's title says the same of the needs *under the caret*, and on a yield row it reads `waitsOn` in the row's placing, before the caret reads the closure. From the `hub` delivery that carried AFK-12885's change at 16:07 UTC on 4 Dec 2026, a yield row's `row` look keeps its caret listing such a need with its word, ends the list with that line, and can be pressed; until then the button was disabled for it. The header row wraps (`flex-wrap`) so a narrow pane drops the button under the ref rather than clipping it. It is the pane's one filled button: **every row's Ready in `YieldTable` is `ghost`** (the `row` look of `PlaceButton`). There is no run line and no Start/Stop: an unstarted row reads `not on Activity`, in the order or not, and a queued row's needs mark turns peach while the row is stalled. With `placing` false, the epic pane draws no `Place N` and `YieldTable` no Place on its rows. A hand start past the cap is Start now, in the todo pane's `⋯`.

### The exploration details pane

`ExplorationDetails.tsx` (AFK-231) is the Explorations screen's right-hand
column (the Spend row, AFK-318, reads `details.spend`: `$72.38`, dollars only
since AFK-914, and no row at all with nothing recorded), `bg-card`, open behind a ghost `xs` **Details** button in the
`SessionHeader` row (`actions` slot). Open or not is per viewer under
`afk.explorationDetailsOpen`, open where nothing is stored; below `lg` the
same pane is a full-screen sheet over the chat (`fixed inset-0 z-50`), opened
only by the button and closed by the pane's `PanelRightClose`. Sections are
always open, each a `border-b p-3.5` block with an uppercase `text-2xs` head
and a muted aside, in the canvas's order: Vitals (ref, status, then a `dl` of
model, started, turns, **Spend** and a `role="meter"` context bar in
`bg-info`), Prompt (clamped at six lines behind
Show all), Agenda, Designs, Yield, Documents. A Documents row
(AFK-233) is unbordered: the title in `text-sm`, then a muted
`text-2xs` line of verb · where — `written`, `edited twice`, `moved`, joined by
commas, then `on epic`/`on todo` with a `RefChip`, or `product <name>` /
`client <name>` — and the head's aside counts each document once by the most
done to it (`2 written · 1 edited`). What the session keeps of its own leads,
drafts, then plans, then records, and its line reads `draft`, `plan` or
`record` · on this exploration — `draft` in `text-warning`, the other two in the
line's muted text — counted the same way in the aside (`1 draft · 1 plan · 1
record`, AFK-1318); a kept document opened in the transcript's place on
Explorations wears the same words and colours. A document's own page (Docs at a product
or a client, `DocsView`) names its writer in the byline through `DocByline`: `folder ·
written by <FiledBy verb="written"> · updated …`, the clause absent where no
session is recorded. Under the byline, there and in a kept document on Explorations, sit
`Document` and `History <count>` tabs (`DocTabs` in `DocHistory.tsx`, AFK-1974): History
lists the versions (version, when, writer, kind, `+added −removed` in `text-success` and
`text-destructive`; an accept as an `Accepted` pill with the person's avatar), the version
picked shows its diff in a bordered box, removed rows on `bg-destructive-soft` and added
on `bg-success-soft` with the changed words marked a shade stronger, and Read this version
opens the Document tab under a muted `As of version n · date` line with Show the latest.
From the `hub` delivery that carried AFK-13840's change at 19:41 UTC on 15 Dec 2026, `DocTabs` takes the head (title, description) and the byline apart, and sets *Print or save as PDF* at the end of the byline's row, an outline `Button` with a printer that calls the browser's print, on the Document tab and on a version being read but never on History; below `lg` it is a 44px icon button with that name ([the design](design:5ae22dbb-fee8-4505-b7f2-eb48c57f9493@4)). On paper only the document prints (`data-print-doc`, the print media at the foot of `globals.css`): the app around it, the tabs, the press, Copy and the `As of` line are left out, the screen byline gives way to one only paper carries (`folder · written by … · version n · d MMM yyyy`, ruled off from the body), the tokens swap to the `--print-*` ink and Latte greys on white, refs print as plain text, tables run full width, code wraps, each mermaid diagram keeps its drawn colours on its dark ground (`print-color-adjust: exact`), and tables, code blocks and diagrams don't split across a page.
On a phone History and a version are drill-in pages of their own. At desk the versions sit beside the version picked, split by the shared divider (AFK-8092), and where History's own width can't hold the list at its smallest beside the version picked at its 320px floor, it shows one at a time there too, the version led by `‹ History`. Designs (AFK-846) lists afk's own designs first, from
the store (`explorationDetailsFor`'s `designs`: the drafts it holds and those
it published that have since moved), each a `DesignRow` (`AttachedDesigns.tsx`):
a bordered `bg-secondary` link to the design page with its first board's still
in a `w-24` box, the title, and a muted `text-2xs` line of version, board count
and relative time, led on the exploration's own pane by `draft` or `plan` · on
this exploration where the session still holds it (`kept`, AFK-1318). A
design's page names a session-held design's owner as `<ref> (draft)` or
`(plan)`. Under a muted uppercase "On claude.ai" head follow the
pages an older session published there (AFK-232): bordered `bg-secondary`
cards linking out in a new tab, the title ending in ↗ (`ExternalLink`, AFK-3735), then kind (`canvas` or `page`),
publish count and relative time, with no thumbnail; that half is
`designsFrom()` in `transcript.ts`, a fold of the Artifact publishes by page
URL. The same `DesignRow` lists a todo's designs under its attachments
("1 design") and each drawer's plan designs in an epic's *Drawn by*. A
product's and a client's Docs page (`DocTree`) lists the designs that owner
holds under its tree, beneath a muted "Designs" head, and its header counts
them beside the docs ("1 doc · 1 design", AFK-927). From the `hub` delivery
that carried AFK-14482's change at 10:47 UTC on 22 Dec 2026, a product's Docs page lists its artefacts
between the tree and the designs, beneath a muted "Artefacts" head, each a row
as a tree document's is (a card's row below `lg`), and the header counts them
apart ("2 docs · 1 artefact · 1 design"); below `lg` the header shows the
docs and artefacts part of that count, without the designs. Where a product
holds artefacts and no tree document, the tree's empty words say the tree is
empty and point to the artefacts below. An artefact's byline reads
`Artefact · updated …` with no writer, and on paper `Artefact · version n ·
d MMM yyyy`. From the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, a
person who steers at the product has *Send for review…* after *Print or save
as PDF* (below `lg` a 44px icon named *Send for review*), which opens
`ArtefactReviewDialog`, a copy of `DesignShareDialog` with *Print for review*
in its footer; under the byline's row the artefact's facts (`ArtefactFacts`, a
bordered `dl`, each label beside its line at desk and over it below `lg`)
hold the Review row first, on every artefact: the version sent, when, and
until when its link is open, with *Copy link*; a print's version and day; or
"Not sent for review yet."; and each send draws the version's diagrams again
in the print colours (`PRINT_MERMAID_CONFIG` in `diagram-png.ts`, ink on
white, SVG text labels) and sends them as PNGs. From the `hub` delivery that
carried AFK-14487's change at 10:47 UTC on 22 Dec 2026, an Admin of the product has *Publish to
Confluence…* after *Send for review…* (below `lg` a 44px icon named *Publish
to Confluence*), only while a version sent for review is newer than the one
published; its dialog (`ArtefactPublish.tsx`) lists the space, the parent
page, the page title and the version in a `dl`, and *Publish* reads
*Publishing…* or *Checking for secrets…* until afk answers, a refusal in
afk's words or Confluence's as `role="alert"`. From the `hub` delivery that carried AFK-14528's change at 10:47 UTC on 22 Dec 2026, the dialog's Parent page line names the parent by the title afk's server reads in Confluence as the dialog opens, by "Page ⟨id⟩" while that read is on its way, and by "Page ⟨id⟩. afk couldn't read the title: ⟨why⟩" where it fails. From the `hub` delivery that carried AFK-14487's change at 10:47 UTC on 22 Dec 2026, the facts' *Confluence* row,
after Review on every artefact, reads "Not published yet. It goes under page
⟨id⟩, in space ⟨key⟩." (or that no place is set), and after a publish
"Version n, published on ⟨day⟩ by ⟨person⟩, under page ⟨id⟩, in space ⟨key⟩."
with *Open in Confluence*; from the `hub` delivery that carried AFK-14528's change at 10:47 UTC on 22 Dec 2026, that line names the parent by the title the publish read ("under ⟨title⟩, in space ⟨key⟩"), and by "page ⟨id⟩" only where no publish has read it. From the `hub` delivery that carried AFK-14487's change at 10:47 UTC on 22 Dec 2026, a newest press that was refused shows above the
facts as a `role="alert"` box on `bg-destructive-soft` with a `CircleAlert`:
"**Version n wasn't published.** ⟨why⟩", until a later press. From the `hub` delivery that carried AFK-14492's change at 10:47 UTC on 22 Dec 2026, where that refusal read back an edit someone made in Confluence, a *Confluence edit* row follows the Confluence row until a publish writes the page (`ArtefactConfluenceEdit.tsx`): "⟨person⟩'s edit of ⟨day⟩, read back from Confluence." with *Show the edit*, and *Take it in* and *Turn it down* for a person who steers on the product, as links in the line as *Copy link* is, joined by " · "; once decided, "⟨person⟩'s edit of ⟨day⟩, taken in as version n by ⟨person⟩ on ⟨day⟩." (or "turned down by …") "The next Publish writes over the page." *Show the edit* opens a dialog drawing it with History's `Diff`, the presses in its footer. The publish dialog then says in `text-warning` whose edit it writes over and who decided it. From the `hub` delivery that carried AFK-14485's change at 10:47 UTC on 22 Dec 2026, an
artefact that names sources shows its facts under the byline row and above the
tabs (`ArtefactFacts.tsx`): a bordered `dl` in `text-xs`, each row its muted
label in a `lg:w-28` column beside its line, the label over the line below
`lg`, and off paper. Its *Drawn from* row, only where the artefact names sources (from the
`hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, below the Review row every
artefact shows), lists each source on a
line, linked to it; a source changed since the version drew on it is followed
by `text-warning` words with a `TriangleAlert`, "Changed since: this version
drew on version n, and it is at version m now.", and a deleted one by
"Deleted since this version drew on version n."

A `design:` link in markdown (`[title](design:<id>[@n][#board.html])`) on a
line of its own (`remark-design-lines` marks it: alone in its paragraph or list
item, between breaks, or beside only other design links) is a
`DesignCard`. Inside a sentence it is `DesignInlineLink` (AFK-2643): a prose
link, coloured by `.prose-doc a`, to the design page, whose preview card on
hover shows the still, title and version line; on touch a tap just opens the
design, and a gone design reads muted with a dashed underline and "design not
found". The card is `.design-card` in `globals.css`, a bordered `--secondary` block
at most 22rem wide (13rem for a board under 600px wide) holding the board's
still (`.design-still`, white-backed, cropped from the top) over the title and
a muted line of board · version · board count. A `publish_design` row in the
transcript links the design ("Design" · title · version) in the same tab and
shows its first still beneath, at most 20rem wide. Yield rows are state dot · title ·
`RefChip`: `bg-success` done, `bg-primary` in flight, a muted ring open, a
muted fill won't do, closed rows struck through. Yield is grouped by epic
(AFK-1592, `explorationDetailsFor`'s `groups`): products it created first, then
a bordered `bg-secondary` block per epic — its own epics, then every other epic
a todo it filed sits in, whoever made it — headed by a link of the inert
`EpicPill`, title and `RefChip`, then a `role="img"` bar of the whole epic
(done `bg-success`, in flight `bg-primary`, open `bg-muted-foreground/30`,
absent with no members), a `text-2xs` line of `22 of 24 done · 2 open` and, on
the right, `filed here: 11 of 12 done`, then the open todos it filed there and
its closed ones folded behind a `ChevronRight` `11 done` button. An epic it
created with nothing filed into it still has its block. Todos in no epic follow
under a muted *Not in an epic*, not folded, the label left out where there are
no blocks. The aside counts its own todos (`12 of 13 done · 1 in flight`).

### The washes, and who else wears them

`--primary-wash` `#36314a`, `--warning-wash` `#46393e` and `--success-wash`
`#364143` are the grounds a todo takes while a session is on it — mauve for
working, peach for one that needs you, green for one that has delivered
something nobody has read (AFK-266). They are opaque rather than the `-soft`
tints, because a card sits on a ground of its own and a translucent fill would
read differently on each; each is the composite already taken over
`--secondary`, mauve at 14% and the two warm hues at 18%, since a warm hue on
this cool ground reads weaker than mauve at equal strength.

Green is the odd one and worth naming as such: the other two are asking for
something, and it is not. It says *there is something here to read*, and
reading it — opening the session's transcript — is what takes it away, after
which the card reads as one with nothing running. It takes `--success`, which
is what green already means everywhere else in this app.

The surfaces that wear them must keep agreeing, and `sessionWash` in
`session-wash.ts` is the one function that decides, so they cannot drift:
the board's master row (`TodoBoard.tsx`), the
Explorations row, and the card a hovered ref opens (`RefPreview.tsx`,
AFK-136). That last is deliberately not a private treatment — a ref that
previewed a live todo in some other colour would be a second vocabulary for the
same fact. Since AFK-186 the wash is all any of them says of a session — no
mode pill, no `needs you` word, no activity line — and Activity's todo card
follows: peach is the word.

Activity's card says one word at its band's end, because a card says things a
ground cannot — `parked`, `resting` for a parked Do that will be revived (a parked card in Blocked, Landing or Proving, since AFK-1747; one in Waiting on people says `parked`), and `queued`, muted, for a Do whose wait is over and which resumes once a slot frees (AFK-4932), in whichever column it resumes into, where it says `queued` in place of `parked`, `resting`, its round or `landed` —
and because two of the verdict's states take a ground that is already spoken
for and need a word to tell them apart: `waiting` on the working mauve,
`stalled` on the peach a question wears; `compacting` sits on the working
ground too. A card in Verifying says its round instead, `round 2`
(`verifyRoundWord` in `verify-words.ts`; `activityWord` gives none there), and
wears the working mauve while its Verify's session is live, so Activity's
`N running` counts it as it counts a Do. A send-back reads
`round 1 · the Verify sent back 2 findings` on the card in whatever column it
sits, until the Do asks the next round or the change passes (`sentBackLine`). Which word is `activityWord` (`domain/activity.ts`); its text and colour are
`ACTIVITY_WORD` (`activity-words.ts`), shared since AFK-563 by the card, the
ref hover card and an epic pane's member rows, so none can drift. The rows,
having no ground, also spell `working` and `needs you`.

A todo's hover card names exactly one place, as an outlined uppercase badge
after its ref (AFK-563): its Activity column (`Waiting on people`, `Blocked`,
`Building`, `Verifying`, `Landing` or `Proving`, since AFK-573, AFK-1747 and AFK-2290; an epic's member rows say the same
word) followed by the card's word (none
where the ground speaks), else `Stopped`, `Icebox`, `Scheduled` and its day, `In your Inbox`
or `Sent back` for a hold (its band already says Ask or the amendment, so the badge
says only where it is, AFK-3455), `Waiting` on a condition or its needs, `Up next` while it is in
its product's Up next, else `In your Plan` (its title saying where it waits
for its readiness check), or `Not placed yet` in no order; a closed todo reads `Closed` or
`Won't do`, never Done. The server reads it (`todoPlace`, `standing.ts`), the
todo's standing in the hover card's words (AFK-2011), from every fact Activity
reads, and sends it as `TodoPreview.place`.

**Every kind of ref wears one face, in four lines** (AFK-3455, as the ref pages design's hover board draws it, AFK-3411). `Face` in `RefPreview.tsx` draws it for every kind, so the lines keep one order:

1. **The band:** the ref's `RefIcon`, drawn from the card's own preview, then a `RefChip` with no icon, then `· ` and what it is in words (`refKindWord`: the todo's kind, `Ask`, a trust todo's `Ops policy amendment` (from the `hub` delivery that carried AFK-11181's change at 08:12 UTC on 30 Nov 2026, the document it amends in the words the Inbox subject gives a plain amendment of it, such as `Security standard amendment`, a first draft's or a rewrite's alike, and `Amendment` where nothing says which), `Milestone`, `Epic`, `Exploration`, `Journey`, `Codebase pass` or `UX pass`, or the manager's role from `ROLE_LABEL`), and at the right the product's name only where the page isn't in that product's scope (`useScope`; a todo's own page holds its product's scope). A todo's icon is grey beside its epic's pill.
2. **The title**, clamped to three lines.
3. **Where it stands:** a todo's place badge and word, as above, with the incident badge ahead of it while open (AFK-4028); an epic's progress, `3 of 6 done` in the text colour and `1 in flight` in mauve; a session's word, `needs you` in peach, `waiting` and `stalled` from the rest verdict, `finished` in green, `ended` muted, `error` red, and none while it runs, since the wash says so; a journey's badge (`Being built`, `Complete` or `Retired`, `JOURNEY_STATE_LABEL`) and what that means for its test (`JOURNEY_STATE_NOTE`).
4. **One line by kind:** a todo in an epic wears the epic's pill, inert; an open milestone reads `16 left · second on Plan · Thu 30 Oct` (what is left and its date from the Plan strip's remembered read, `plan?milestones`, and its place among its Plan's placed rows from `TodoPreview.planPlace`, left out where its row isn't placed); an open trust todo reads `Unblocks` and the open todos that need it as chips, from its needs read; an epic wears its pill, then `drawn by` and the drawing session's pill where exactly one session drew it (`EpicPreview.drawer`, blanked by `sessionFor` for a reader who can't see its scope), else `drawn by N sessions`; a session reads `↳` and what it filed; a journey its roles, each an outlined badge.

A line with nothing to say is left out. The milestone's and the trust todo's second reads are asked only once lines 1–3 have drawn, and a failed read leaves the line out. A ref that names nothing is its band alone, `AFK-9999 · Nothing has this ref`, with no icon and no link: a 404, or the fence's 403 for a ref it can't place. Any other failed read is the ref under the shared line, *AFK-9999 couldn't be read. …* in `failureLine`'s words, muted and `role="status"`, with *Open AFK-9999* beside it at a desk as on a phone's sheet, so the ref's page is still a press away; while open it reads again one try at a time, after a gap that starts at a second and doubles to a minute, at the first nudge or minute's tick past the gap, and at the next open (AFK-8509, AFK-9351). A pass wears no `Codebase` or `UX` badge: its band says so once. The card is 288px, on the session's wash where one is live (never for an epic or a journey), and stays one link to the ref's page with no body excerpt (AFK-136).

**At a desk** a hover opens the card after 400ms and a click goes straight to the page. **On a device with no hover**, at any width (`(hover: none)`, read in the click handler), a tap opens the same face in a `Sheet` from the bottom instead of the popover, at a phone's sizes (an 18px icon, `text-xs` band, `text-base` title), on the same wash, over a 48pt `Open AFK-n ›` link to the page. A tap outside the sheet closes it, and so does a drag down from its grip past 72px; a shorter drag springs back. There is no first-tap popover any more.

**The todo pane's head** (AFK-215) is three things, and nothing else competes
for the header row. That row is the kind glyph, the `RefChip`, the badges (an
open incident's `IncidentBadge`, a milestone's pill on the pane but not the
page, and an **iced badge** where the todo is iced: `bg-info-soft text-info`, a
`Snowflake` and `iced · <relative>`, the moment in its title), and the actions
pushed right. Where the row runs out of width it wraps between its pieces
(`flex-wrap`, AFK-9115), the actions dropping to a line of their own, so no
badge is squeezed to a sliver and ⋯ never passes the pane's edge; a badge
ellipsises only on a line too narrow for it alone. Below `lg` the row is at
least 44px tall (`max-lg:min-h-11`, AFK-4470), so the ref's 44pt box stays
inside it even for a reader who doesn't steer, for whom the row draws no
buttons, and the chip gives back its negative margin there (`max-lg:my-0`), so
the box sets the height of the line it stands on, and a wrapped line never lies
under it. Under the
row come the pill line
(`TodoPills`, AFK-3404: the epic's pill, then the kind's, a button whose
popover says what afk reads the todo as and why, then a slot for the size's),
the title, and the **journey line** (`TodoJourney`, AFK-1663) in the
byline's place: one line of steps from filing to production, `Filed <when> ·
<filer>`, what it waited for (`Waited 4 days` once its Do is over, `Started
<when>` while it runs, what holds it before), `Do` (its span once the Do waits
on its Verify), the Verify step (AFK-1747: `Verifying round 2 · 4 min` while a
round runs, `· waiting for a slot` while one is queued, `· sent back 3` after a
send-back, then `Verified round 2 · 3 fixed`, whose rounds open in a popover,
`RoundsList`, each linking to its session), `Landing` while its Do sleeps
on its landing (`2 ahead on afk`, `next on afk`, `checking: suite · 4 min`,
opening the landing's own page, `/landings/<id>`, with no separate Do step, AFK-2292, AFK-4952),
`Landed` (opening the landing's page too; from the `hub` delivery that
carried AFK-10697's change at 22:24 UTC on 26 Nov 2026, on Activity, Started, Do, a Verify round,
Landing and Landed open what they name in the session pane beside instead,
`?session=<id>` or `?session=landing:<id>`), then how far its
change has got (`prd · soak: 17h of 24h · till too`, opening a popover of each
thing released, with Open in Releases). A todo that changes no code (a hold,
or one afk reads as landing nothing, `lands_code` false, AFK-3404; unread, it
draws Verified, Landed and Released as before) ends at `Closed`, as does a closed one with no
landing, `Closed as won't do` where it was. A hold is never Do work, so an
open one draws no `Do` step: `Filed › Waits on you › Closed`, its Closed step
saying what closes it, off `doneWhen`'s branches (`holdClosedWhen`, AFK-1997):
`once you press Done`, `once the key is saved`, `once its amendment is
accepted` and so on, titled with the whole Done-when sentence. A sent-back ask
reads `Sent back · to the ops manager` instead of `Waits on you`. A click op reads `Waits on you · approve it` until it is approved, and `Approved · <when>` after (AFK-10219). From the `hub` delivery that carried AFK-13961's change at 19:41 UTC on 15 Dec 2026, `you` is only the reader's whose Inbox holds the hold's item and to whom nobody else was assigned it; every other reader reads whom it waits on, as `journeyWhom` (`journey-whom.ts`) reads its Inbox address: its assignee, an ask's owner where they are an Admin, else `the Admins`, a trust todo's `the Policy approvers` (`Waits on the Admins · the steps are theirs`, `Waits on Bo Lind · their approval`, `Waits on the Policy approvers · a change to trust`), in `bg-info-soft text-info`. So does `On Activity · waiting on <name>` (`waiting on a person` where nobody is named or owns it), a Do parked on a stored question or a Security standard amendment (`waiting on Bo Lind's answer in the Inbox`, `an answer`, `the Policy approvers' answer`), and a live Do's word, which reads as the session header's (`statusWordFor`); the warning tone shows only where the words say you (`journeyWho` in `journey-steps.ts`, `useJourneyWho` in `TodoJourney.tsx`, which Revive's title reads too). Past steps are muted with a
`Check`; the current one wears `bg-info-soft text-info` under way,
`bg-primary-soft text-primary` while its Do works, `bg-warning-soft
text-warning` (a `Hand`) waiting on a person; steps to come are faint with a
ring. Each mark is hidden. From the `hub` delivery that carried AFK-10668's
change at 22:24 UTC on 26 Nov 2026, a screen reader hears a step's state in hidden words
(`STEP_STATE_WORDS` beside `Mark` in `TodoJourney.tsx`, `stepState`):
*done*, *under way*, *waits on you* or *not yet*, only where the step's own
words don't say it, and every step ends in a hidden comma, so the line reads
as a list; before it a screen reader heard a step to come by its bare name. From that
delivery, a done step whose label is past tense (*Filed*, *Landed*) or whose
words say since when adds nothing, and the done Do step (*Do · 4 h*) adds
*done*; a step waiting on you adds *waits on you* unless its label or words
name you; a step under way adds nothing; a step to come adds *not yet*, but
for a Verifying step, whose words say how its round went, and a Released step
being read (*Loading…*, *couldn't be read*). From that delivery, on a link or
a button the state comes after every word the step shows (*Released, not
yet,*), and on a plain step right after its name (*Closed, not yet, changes
no code,*). From that delivery, the phone's rows, the Path row of a phone's
summary and the places in the Released popover read the same way. From the
`hub` delivery that carried AFK-13320's change at 18:33 UTC on 8 Dec 2026, the Path row (`NowWords`)
never cuts inside a ref (AFK-13313 began it; AFK-13320 keeps a row's own ref
whole too). Where a ref heads a row's name in the step's words
(*Not placed yet · AFK-n Title*, *Plan · AFK-n Title*), the label stays whole,
the title gives way first, and the ref with its *·* sits in a box one line
tall (`h-[1lh]`, `flex-wrap`, `overflow-hidden`) after an empty first item a
line tall, so where it can't fit whole beside the label it wraps out of sight
whole. Where the ref is the label's own object (*Waits for AFK-n*, *With
milestone AFK-n*), the words after it give way first, then the words before
it, never the ref. From that delivery the full path's rows on a phone
(`PhoneStep`) wrap their words rather than truncate, each ref whole with its
icon, the ref heading a row's name included; before it both cut inside a ref
below about 350px. From the `hub` delivery that carried AFK-13320's change at 18:33 UTC on 8 Dec 2026,
the step carries the ref heading a row's name as `rowRef` (only where its
words are that name), taken from the row on the placing (`placing.row.ref`, which
`rowFor` drops wherever it hides the row's name), never read back out of the
words, so a todo's own row keeps its ref whole as any row does (*Not placed
yet · AFK-n, filed by hand*, no space before the comma); before it that ref
went unfound and the line truncated inside it at 320. From that delivery a
todo whose row a person iced on Plan reads *Iced · ⟨row's name⟩*, waiting on
you, with the title *The row is iced in the Plan, so nothing starts it until
someone thaws the row*, never *Not placed yet*. Each step links to what owns it and carries its absolute moment as its
title. Where the line can't hold a step, as in a todo pane at 1024 with the
sidebar open, the step takes the line's width and its words are cut to an
ellipsis inside it, never wrapped: the steps' list is `min-w-0 max-w-full`, so
it is never wider than the line, and the words are `truncate`, while the label
keeps its one word whole (AFK-9791). A cut step's words reach a person whole
where it leads: a Released step's popover lists each thing, and a wait's link
opens the todo. The steps are `journey-steps.ts`'s, from the todo, its reading and
`/api/todos/[id]/journey`; the release step reads `/journey/released` once the
todo has landed, since Releases can take seconds, and until either arrives only
Filed shows. That read is Releases as kept for the product (`keptReleases`,
AFK-2270), the one reading Releases itself shares: while none is in yet it
answers `released: null`, the step stays as it was before the answer, and the
server nudges once the reading lands. Below `lg` the line is a bordered list of rows, each a 44px link.
A scheduled todo gets **its own line** under the journey in
`text-info`: a `Calendar` and `Surfaces <day> · <until>`. There is no closed or
scheduled badge; the journey and that line say both. Under the journey, the same
**spend line** the epic pane wears (`SpendLine`, from `/api/todos/[id]/spend`,
AFK-318), led on the todo pane by `edited <relative>` where its text has changed
since filing: the todo's sessions' turns plus any eval run one of them started, as
`$ · N sessions` (no share of a limit since AFK-914), absent with nothing recorded.
Since AFK-1747 a todo with Verify sessions reads `$4.20 · 1 Do · 2 Verify
sessions` (`verifySessionsWords`, the Do count from the journey's `dos.count`),
and while its Verify's session is live the pane links to it, `Verify · round 2 ›`, everywhere but
the desk detail on Activity, where the session region beside it shows that Verify itself
(`sessionBeside` hides the link at `lg`, AFK-2289). The per-session
figure is on each session row of the foot's **Work** section, on the row's
second line at the title's end (`ReferenceRow` keeps such a row on two lines at
every width, because one line left the title nothing in a 184px pane) — a
session's own turns, so the rows can sum to less than the headline — and on the
rows of the session history dropdown (`SessionHeader`). The filed-by and epic
chips that shared the header until then drew over each other on a phone and
lost their names on a desktop pane.

**Who filed it** is `FiledBy` (`FiledBy.tsx`), in the byline's register:
the session's ref as the prose pill in place of the Claude asterisk (AFK-1836;
a Do or a Chat by its todo's ref, `todoRef`, and the asterisk only for a
session with no ref), its name, and a link into it, capped at `min(100%, 15rem)` so the name truncates and `filed by`
never strands on a line above it. It reads `filed by you` for a human and
plain `filed` for a row from before the platform recorded who. It takes
`verb`, and the epic pane's byline says `created by` with it. The bordered
`FiledByChip` both panes wore until AFK-215 and AFK-228 is gone.

**The epic is a relation too**: an **Epic** section leads the pane's foot,
above Needs, in `ReferenceRow`'s shape: the `Layers` icon (kind `epic`), its
ref, its title and `N of M done` from `TodoEpic.members` / `done`. It passes
`counted={false}`, because it holds one row by nature, and `onOpen`, which
opens the epic's pane in place on the product board, as the pill does.

### Where colour is *not* a token

Nine sites carried hardcoded colour before TODO-91 and now draw from the
palette. Worth knowing they exist, because they are the places a future swap
has to visit:

- `layout.tsx`'s `themeColor` and `manifest.ts`'s `background_color` /
  `theme_color` — crust, spelled out, because metadata cannot read CSS.
- `scripts/gen-icons.mjs` — two byte-triples (crust ground, mauve dot) for the
  three PNGs under `public/`. **The output is committed, so the script must be
  re-run by hand when the palette moves**: `node scripts/gen-icons.mjs`.
- `.cc-dot-success` / `-failure` / `-warning` in `globals.css`, the send/stop
  button and the context-pie stroke in `SessionChrome.tsx` and
  `SessionPanel.tsx` — see *What is exempt* below.
- `.prose-doc pre` — the code well, now `var(--background)`. `.prose-doc img`
  and `.prose-doc .asset-chip` beside it draw from the palette from the start
  — see *What stayed hand-rolled* below for why the chip is CSS at all.
- `run-status.ts`'s two Tailwind literals, now `bg-success` / `bg-destructive`.

### Mermaid

How afk themes Mermaid to Mocha, draws and frames the architect's C4 views, and zooms a design's boards is its own document: [Design system: Mermaid, C4 views and boards that zoom](design-system-mermaid-c4-views-and-boards-that-zoom.md).

### Radii

`--radius` is `0.5rem`, and `--radius-sm…2xl` are pinned to Tailwind's stock
values in `@theme`. Without that pin, shadcn's `0.625rem` would have silently
shifted every `rounded-lg` in the app.
