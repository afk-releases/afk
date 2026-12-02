<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: loading states" (8d130e09-5ea1-4a4a-925b-432d594ed7cc); change it there. -->

# Design system: loading states

## Loading states

afk has no skeleton vocabulary; a region that has not had its first answer
says **`Loading…`**, and never its empty state (AFK-192). `Loading.tsx` is the
one component. It shows the muted line only once the wait has lasted 200ms
(`useDelayed` and `WAIT_ANNOUNCE_MS` in `client-data.ts`, which the
transcript's "Loading transcript…" uses too), so a local load draws nothing
rather than a flash. `inline` makes it a span, for use inside a button or a
line of text. `MissingOrLoading` uses it.

**A first read that failed** (AFK-4652). `useDetail` reports `failure`, in
`failureLine`'s words, while the endpoint has no answer of its own and its last
read failed, and clears it once a read succeeds. A refetch that fails with an
answer on screen reports nothing. From the `hub` delivery that carried AFK-11366's change at 08:12 UTC on 30 Nov 2026, a 409 marked `x-afk-superseded` (`SUPERSEDED_HEADER`), for a tried pace a later press or the chosen pace made moot, sets no `failure` either, so its region keeps `Loading…` until a later read answers (`superseded` in `client-data.ts`). `Loading` takes it as `failure`, with an
optional `name` and `then`, and draws `ReadFailed` in place of `Loading…`:
*This couldn't be read.*, or the region's name in place of *This*, then the
failure's words, muted and `role="status"`, at once rather than after 200ms,
since afk has already answered. Plan's page reads *Plan couldn't be read. …
Plan shows it once a later read brings it.* `MissingOrLoading` takes `failure`
and names the page by its title, or by `name` where the title doesn't read as a
place (*This journey*, *The tech lead's page*). A region that waits with words
of its own (an Inbox pane's *Opening the journey…*, the status bar's *Reading
what's working…*) draws `ReadFailed` in their place, and inline it takes the
size of its line. The line is never drawn inside a control: New product's
Client select and the session picker read it beside them. The hooks between a
read and its region hand `failure` on: `useRowTodos`, `useInbox`,
`usePagedSessions`, `useOverview`, and `useDoc` as `docFailure`; the Inbox's
History, a todo's pane (`useTodoPane`) and a session's transcript
(`useLiveSession`) read outside `useDetail` and keep a `failure` of their own
the same way. The transcript's stream opens again by itself, from the last seq,
once the browser has closed it on a failed reply (1 s, doubling to 30 s), and
before its first `state` frame fetches the same URL once for the reply's words:
*This transcript couldn't be read. … The transcript shows here once a later
read brings it.*, in place of *Loading transcript…*. After a frame a failure
says nothing, since the reopen mends it (AFK-8504).
The regions swap the answer in when a later read brings one.

**A read a place makes when it opens** (AFK-8509) goes through
`useReadOnce` in `client-data.ts`: its answer, `missing` where the reply
means there is none (a 404 unless the place says otherwise), and `failure`
in `failureLine`'s words while there is nothing to show. A read that failed
reads again by itself (`useAgainWhile`, which subscribes to the live channel
only while something has failed), and at the next open of its place. It tries
one request at a time (AFK-9351): while a try is out, no nudge or tick starts
another, and once it has ended the next waits out a gap that starts at a
second and doubles at each failure in a row up to the minute, so the first
nudge or tick past the gap tries again. A success, a new URL or a reopen
starts the gaps again. Each try gives up at 20 seconds
(`ATTEMPT_DEADLINE_MS`), past the hub door's 15, and the clean-up aborts it. These keep a `failure` of their own the same way,
each drawing the shared line in place of its waiting or empty words:
- the Todos list's closed half (`useClosedHalf`): *The closed todos couldn't
  be read. …* in Loading…'s place, and the Filter rows leave their counts out
  on Closed until its page answers, after each filter press too;
- a ref's hover preview and its sheet (`useTodoPreview`): *AFK-n couldn't be read.
  …* with *Open AFK-n* beside it, while a 404 or the fence's 403 still reads
  *Nothing has this ref*;
- the terminal drawer's and the phone sheet's list: *Your terminals couldn't
  be read. …*, afk's own refusal included, where the problem line goes;
- Add account's Models table (*afk's models couldn't be read. …* in the
  table's place, never a head with no rows), this installation's CA
  certificate (*This installation's CA certificate couldn't be read. …*,
  while its 404 reads *Not made on this installation yet*) and a keyless
  account's issuer (*afk's issuer couldn't be read. …* beside its sentence);
- the designs a todo or a product owns (`useOwnedDesigns`): *This todo's
  designs couldn't be read. …* where its designs and under its Attachments
  row, and *The designs couldn't be read. …* under Docs' tree, whose pane
  then reads *No docs yet.*, never *Nothing to read yet.*;
- an `asset:` image or file and a `design:` link's still in prose (`DesignCardLink`), *This file
  couldn't be read. …* and *This design couldn't be read. …* inline where it
  would stand, carrying `data-asset`; a pinned design on a Question or a
  slide draws the line with its open link beside it, at the pinned version.
  The wait still draws nothing, a 404 keeps the missing chip, and an inline
  `design:` link keeps its words and link;
- an old Inbox link `?item=question:<id>` (`useOldQuestionKey`): *This item
  couldn't be read. …* in the pane, and above the list on a phone, keeping
  `?item=` until a read opens it;
- a document attached to a todo: *This document couldn't be read. …*, while
  a 404 or 403 reads *That document is gone, or isn't one you can read.*, as
  Docs does (`DOC_GONE`);
- a journey recording's files: *This recording's terminal couldn't be read.
  …* and *This recording's HTTP exchanges couldn't be read. …*;
- the Place menu, which reads at each open: *The Plan couldn't be read. …*
  and *The milestones couldn't be read. …*;
- a session's screen viewer (`useScreenSocket`): *Connecting…* until the
  socket opens, and *This screen couldn't be read. …* where the ticket is
  refused, the socket closes before it opens, or it hasn't opened within 20 s
  (*afk couldn't be reached.*), trying again one try at a time, after a gap
  that starts at a second and doubles to a minute (AFK-9351).

A todo's pane names its failed read *This todo couldn't be read. …*.

The rule at each site is `data === null` from `useDetail`, never an empty
array defaulted from it:

- **Counts are left out, not zero**: the `TodoFilter` rows
  (`Row` takes `n: null`), the Clients header, and a product row's run dot.
- **Sessions**: `LiveSessionsProvider` holds `null` until loaded, so nothing
  says "none" before it knows. `SessionHeader` and `SessionStrip` take `loaded`, and `SessionHeader` `failure` too, its trigger then reading only *Sessions*. Before it, a
  `?session=` the list has not seen reads as loading, not `Starting…`.
  `SessionScreen` and a role's tab hand the header their `failure` too. A
  session's Details pane (AFK-8506) takes `rowRead`, the `loaded` and
  `failure` its host holds: until the host's read answers its status line reads Loading… in
  place of the dot and the word, or *This session's status couldn't be read.
  …*; once it has, the row's word, or the stream's status for a session the
  read hasn't caught. Turns reads Loading… until the stream's first frame and
  is left out while a failed first open stands. Spend reads Loading… until
  `/details` answers; where that first read fails, *What this session made
  couldn't be read. …* stands in Yield's place and Spend is left out. Asks
  comes with the read.
- **A session's controls** (AFK-8507): nothing a press acts on is a default
  drawn before its read answers. Before the list loads, `SessionHeader`'s End
  asks first, with no lede since the status is unknown, and the ask closes
  where the list then says End no longer applies; once loaded, a session it
  hasn't caught is `starting` and ends on the press. The stage's End on a
  product manager's tab does the same until the stream's first frame, and
  while a failed first open stands (`StageEnd`'s `known`, AFK-8506). A session's
  transcript claims no turn before the stream's first `state` frame
  (`useLiveSession`'s `heard`, AFK-9115): until it, `busy` and `active` are
  false whatever the default status, so the panel draws no working row, no
  Stop and no *Queue another message…*, and Escape interrupts nothing.
  `StageEnd`'s `known` and the Details pane's Turns read `heard` too, since
  `loading` also ends with no frame on a page opened hidden or behind the
  build. With no live Question, Command or permission up, a session panel's
  foot reads Loading… in the composer's place until the stream's first frame
  and `/stored-questions` (`useStoredCards`' `read`) have both answered, since a
  live Question or Command from the stream may own the slot; while a failed
  first open of the stream stands, nothing stands there, so the transcript's
  failure line is the panel's only line. A failed first read of what the
  session stored for you says *What this
  session asked you couldn't be read. …* above the composer. The Explorations composer (`SessionComposer`) holds Start until
  `/api/models` answers, reading it again every 15 s while it has none: its
  dial names no model, Loading… stands beside it as *Starting…* does, and a
  failed read says *The models couldn't be read. … Start waits until they're
  in.* above the box. Where the catalogue came back empty the dial names the
  seeded model a start sends. A Command reads Loading…, or *Your terminals
  couldn't be read. …*, where *Open in terminal* goes until `/api/terminal`
  answers, only for a person it could be drawn for. The effort row takes
  `known`: a live session's reads *Effort (Loading…)*, disabled with no thumb,
  until its own model read answers (`useLiveSession`'s `effortKnown`).
- **Docs**: `useDoc` returns only the doc whose id is selected, plus
  `docLoading`, and `docFailure` where its first load failed. A switch never leaves the old article under the new pick, and
  a deep link never shows "Pick a document" meanwhile. A link whose document is
  gone, or one the door refuses (a 403 as a 404), drops `?doc=` by a replace and
  reads `docGone`, and the pane says *That document is gone, or isn't one you can
  read.* until another document is picked (AFK-7208).
- **The chrome's status** (AFK-4708): `useAppStatus()` is null until
  `/api/status` first answers, which can take seconds on a hub, and nothing
  that reads a claim off it makes one before then. The Switcher reads
  Loading… where it would say *Nothing matches.* Activity's header holds, its
  phone account-hold line, Up next's hold line and an Up next region's
  *Starts* and *Held by* read Loading… (`heldWords` gives undefined). Plan's
  queued rows, a todo pane's Plan step and Up next's todos read Loading…
  where a room hold would change their words: `roomHoldRead` in
  `plan-rows.ts`, and the `PlanRoom` context, give undefined until the status
  answers, and null once it says nothing holds. Plan's chart draws a
  not-begun row's stretches faint, with Loading… on hover and as the name a
  screen reader gives them, and the outlined entry in its key reads *Waiting
  on a date, a need or room*. Install now's place reads Loading… until the status, and then
  `/api/release`, answer. Explorations judges End for a session it hasn't
  listed yet at the page's scope as the server resolved it, never the
  switcher's, which has no id until the status answers. Since AFK-8508 an
  Architecture first draft draws Loading… where *Review it* goes, and never
  an *Accept*, until the status names the product's Architect page; a paid
  account's budgets line at All clients, each choice in a pool's *Add an
  account* menu, and a Kiro seat at 0 (which only the status says has no
  cap) read Loading…; the status bar reads Loading… where its Working and
  Held pills go; on a product's pages the nav rail and the phone's tab bar
  list only the pages every product has, with Loading… where the managers
  go, until the status says whether the product is managed; and a todo's
  pane reads Loading… where *⟨cell⟩ is paused* goes beside Start. For anyone
  but an Admin at All clients the status sends no meters or budgets, so
  `useAccountMeters` gives `"withheld"` and those places leave the figure
  out, and a Kiro seat at 0 says who sees its credits: *Its month's credits
  show to an Admin at All clients.* `StatusProvider` hands on the `failure`
  that `useDetail` reports for the status (`useStatusFailure`), so every
  place above draws a failed first read as
  *afk's status couldn't be read. …* in `ReadFailed` in place of Loading…, a
  journey step as *couldn't be read* titled with that line, and a chart
  bar's hover and name in those words.
- **Other first reads** (AFK-4708): Plan's pace button and its popover read
  Loading… until the pace answers, with the stepper locked; a landed todo's
  Released step reads *Loading…* until `/journey/released` answers, which
  it answers null while what a place's version carries is still being read
  off the look (AFK-10005), and *couldn't be read* where Releases' first
  reading failed (AFK-8806), or that reading did; an Activity
  card in Needs you names nobody it waits on until `/api/inbox` answers;
  All clients' Cells card leads with no kind of install until `/api/cells`
  answers; and the Inbox's History pane reads Loading… while it reads a named
  row its loaded pages lack, then the row, why that read failed in the words
  of `failureLine`, or *That item is no longer in History.*
- **Places that drew a claim from a default** (AFK-8506), each reading
  Loading… until its first answer and the shared line, named as below, once
  that read fails. A
  design's *Live links* reads *Live links couldn't be read. … Close this and
  open it again to read them.*, since it reads once. The Inbox's pane draws
  nothing beside a list not yet in, and opens a `?item=` once the list holds
  it. Until the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, a version
  opened by `?v=` on Releases read Loading… (*Releases …*) where it would say
  it isn't listed, or *Where this version stands is still being read. …* while
  the list's reading ran; from that delivery, a `?v=` link opens no release
  until the list answers, and a commit the list can't place is said in the
  `role="status"` line above it once it has. From that delivery too, a
  release opened by a press reads *Reading its todos…* where its todos will
  stand, and, where that read fails, the shared line `ReadFailed` draws, *Its
  todos couldn't be read. …*. Explorations leaves its
  chips' counts out (`FilterChip` takes `n: null`) and reads Loading… or
  *Explorations couldn't be read. …* in the list's place. A todo's
  *Mentioned in* and *Work* pages on a phone name themselves in the line.
  An ask's *Unblocks* row on a phone, the Inbox's *Behind it* and the
  *Behind it* rows in its Needs sections take `behind` as null until
  `/needs?behind=1` answers (*What it unblocks …*, under the row since
  AFK-9161). A todo's Path row on a phone reads Loading… in place of the
  step (*Its path …*, under the row since AFK-9161). An unmanaged
  product's header reads *Run by another team ·* then Loading… (*Their
  tracker …*). New unmanaged product's GitHub rows ask for neither a key
  nor Install (*How afk connects to GitHub …*), and Settings' *Connections*
  and *Tools* cards read Loading… in their rows' place. A pass card's
  *Waits for money* and *Not due until…* lines (*What this pass waits for
  …*, *When this pass is next due …*), Settings' holder warnings, once for
  the card (*Who holds these accounts …*), and Overview's repo landing lines
  (*Its last landing …*) read Loading… in their place. An open milestone's
  line in a pane and the *Where it stands* that leads its page read
  Loading…, and *Where it stands couldn't be read. …* covers both halves of
  the page once the read fails; the page's head line and *Joined* come with
  the read, since the header's flag already marks a milestone and *Joined*
  takes its heading from the read.
- **A card every visit draws** (AFK-9051) shows its head with Loading…
  beneath it until its read answers, and the shared line under its head,
  named by its label, where that first read fails: a product's
  *Allow-list* in Settings (*Allow-list couldn't be read. …*), a client's
  *Grants*, *Reads by afk* and, from the `hub` delivery that carried
  AFK-11819's change at 10:29 UTC on 30 Nov 2026, *Allow-list*, the Security lead's *Guardrail changes*,
  *Vulnerability monitor* and *Transcript review*, and the Delivery lead's
  *Last day*. The head's label carries no count until the read gives one.
  *Products' reach* comes with the read, since only it says whether the
  client has products to keep apart, and so does the Delivery lead's notice
  above Sessions, for which *Last day*'s line stands. Where which cards a
  page draws turns on the read, one line with no head stands for them all:
  the Architect page's `ArchitectNotice` reads Loading…, or *The
  architecture couldn't be read. …*, and its other cards and the first
  drawing's bar come with the read. An unmanaged product's Overview, where
  *Relationships* is that read's only region, draws nothing while it is out
  and *Relationships couldn't be read. …* where it fails (`alone`). A
  sitting's stage reads Loading… until `/decks` answers, and *The kick-off
  couldn't be read. …* where it fails.
- **A region drawn only while something holds** (AFK-8506) arrives with its
  read, and nothing stands in its place while the read is out, since a
  Loading… there would stand on most visits for a region that never comes: a
  hold card such as *Revives held*, the cards and lines drawn only on a hub,
  the product manager's kick-off cards, a todo's spend line, and a todo's
  *Mentioned in* and *Work*, in its foot at desk and as rows of its phone
  summary. A todo's path draws Filed alone until the journey answers, since
  only the filing is known for sure before it.
- **Once such a region's first read fails** (AFK-9161), the shared line
  stands where the region would go, with no head of the region's own, since
  a head would say the region holds; a later read swaps the region in, or
  leaves nothing where nothing holds. A todo's foot at desk reads
  *Mentioned in and Work couldn't be read. …*, and so does a line in its
  phone summary's group where those rows go. The spend line reads *Its spend
  couldn't be read. …* where the spend line goes, as the dd beside the
  side column's *Spend* term at desk, under the phone's *Work* row (or
  where that row goes), and where an epic's phone *Spend* row goes
  (`useSpendFailure`). The path draws Filed, then *Its path couldn't be
  read. …* beside the steps, outside any step's link. From the `hub`
  delivery that carried AFK-12322's change at 05:47 UTC on 2 Dec 2026, those two lines read *The
  spend couldn't be read. …* and *The path couldn't be read. …*, and
  Overview's repo landing line *The last landing couldn't be read. …*. A phone summary row
  never holds the line inside its link: `SummaryRow`'s `below` draws it
  under the row, inside its item, while the row keeps its label, any count
  it knows and its chevron, so the Path row (`useJourneyFailure`) and an
  ask's *Unblocks* row (*What it unblocks couldn't be read. …*) read so;
  *Loading…* inline as a row's value while its read is out stays. In
  Settings at All clients, *Sign-in couldn't be read. …* and *The identity
  provider's groups couldn't be read. …* (the card's label, *⟨Provider⟩
  groups*, once a read has given the provider) stand where the hub's cards
  go, *The revive hold couldn't be read. …* where *Revives held* goes, and
  *Shares* draws its head and *Each cell's shares couldn't be read. …* or
  *Each account's shares couldn't be read. …* for each half whose read
  failed. A pool's *Same as ⟨parent⟩* has *The default pool couldn't be
  read. …*, or *⟨Client⟩'s pool …*, beside its choice, outside the label.
  An approval's lines read *Who approves this couldn't be read. …*. The
  product manager's page draws one *The kick-off couldn't be read. …* where
  the Kick-off card goes, for every card that hangs on `/decks`. A
  session's screen reads *Who can drive this screen couldn't be read. …*
  where Take control and Hand back go, and reads the session's row again
  every 5 s until it answers (a 404 is an answer), so the controls come
  then. Audit reads *Your build of the record of changes couldn't be read.
  …* where the build line goes, and a client's Overview *How the products
  connect couldn't be read. …* where the drawing goes.

The one skeleton in the app is `RefPreview`'s hover card, which has a fixed
shape to hold.

A region whose first answer says afk is still reading what it shows, while
the first reading after a boot is under way (AFK-5438), draws that answer with
`ReadingWords` (muted, `role="status"`): *Releases is still being read. It
shows here once it's in.* Releases' versions and a version opened there
(from the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, Releases' releases
and an open release's gates),
Deployments, Overview's Releases card, a move sheet's gates and Metrics'
finished weeks read so, and Metrics draws a failed read of its weeks the same
way, saying when afk reads them again (AFK-8041). So do Releases' and
Deployments' places where their first reading after a boot failed (AFK-8806),
each saying when afk reads it again and asking again just past that time
(`useReadAgainAt` in `ReadingWords.tsx`): *{product}'s versions couldn't be
read. afk reads them again at 14:05, and they show here once they're in.* on
Releases, *This version couldn't be read. …* for a version opened, *This
version's gates couldn't be read. …* and *This move's gates couldn't be read.
…* for the gates (from the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026,
*{product}'s releases couldn't be read. …* on Releases and *The gates couldn't be
read. …* under an open release's *Gates for ⟨rung⟩*, with no version opened), *Where each of {product}'s places stands couldn't be read.
afk reads it again at 14:05, and it shows here once it's in.* on Deployments
and *Releases couldn't be read. …* on Overview's card. A move's gate
judgement whose read failed with no good reading to answer for it (AFK-9207)
reads the same way under its *Gates for ⟨to⟩* head, in place of *reading
gates…*, on a move in Releases' version pane (from the `hub` delivery that
carried AFK-12340's change at 05:47 UTC on 2 Dec 2026, under an open release's gates), the move onto the hub on afk's
release row and the move sheet: *The gates for prd couldn't be read. afk reads
them again at 14:05, and they show here once they're in.*, the sheet keeping
*As the delivery recorded them, …* above where it falls back to the record.
Where no gate answers, unread or still being read, the sheet's head draws no
*none* and no *The step lists no gate.* Install now's pop-out reads *The hub's
gates couldn't be read. afk reads them again at 14:05, and judges them afresh
if you press Install now.* where its list of gates goes, and Override on a gate
refuses with *prd's gates couldn't be read, so nothing was overridden. afk
reads them again in 40 seconds: press Override again then*, in whole seconds
since the server's clock zone isn't the reader's. A product's row on
Releases at a client or at All reads *Its versions couldn't be read, and afk
reads them again at 14:05* in the warning tone (*Its releases couldn't be
read, …* from the `hub` delivery that carried AFK-12340's change at 05:47 UTC on 2 Dec 2026), and a landed todo's Released
step reads *couldn't be read*, titled *Releases couldn't be read. afk reads it
again at 14:05, and it shows here once it's in.* Up next's band on Activity
reads its own words while its schedule is being worked out, *Working out what
starts next…*, and draws a failed reading in `ReadingWords` at the band's
size, *Up next couldn't be read. afk reads it again at 14:05, and it shows
here once it's in.*, asking again then; meanwhile its head draws no count, the
board draws the band rather than *Nothing on the board.*, and a `?todo=` keeps
its selection until Up next answers (AFK-8807). So do Plan's page, *Plan is
still being read. It shows here once it's in.*, and an Up next card's region
on Activity, *Where this todo sits in your Plan is still being read. It shows
here once it's in.*, each drawing a failed cold read as *… couldn't be read.
afk reads it again at 14:05, and it shows here once it's in.* and asking again
then (`usePlanAnswer` and `PlanWaitingWords` in `PlanParts.tsx`, AFK-8781). The
server answers at once rather than holding the look past the door's 15 s cut,
and nudges once the reading is in, so the region draws it then with no reload.

This part covers a region before its first answer and after a first read that
failed. What a press and a refetch show, and the words a failure reads in, are the
[UX standard](../../ux-standard.md)'s *Nothing a person
starts waits in silence*.
