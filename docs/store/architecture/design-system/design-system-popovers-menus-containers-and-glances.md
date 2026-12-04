<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: popovers, menus, containers and glances" (9ef2810b-d8ba-4bdc-aaed-36ca6379e301); change it there. -->

# Design system: popovers, menus, containers and glances

## Popovers: menu, container, or glance

Three primitives, and which one a surface gets is a semantic question, not a
visual one. All three are Base UI, and all bring the things a hand-rolled
`absolute` div does not: focus management and focus return, arrow-key
navigation, Escape, outside-dismiss, and a portalled collision-aware
positioner. TODO-84 moved the app's last three hand-rolled popovers onto them
and deleted `useDismissOnOutside`, which existed only to serve them.

- **`DropdownMenu`** when the panel is a list of *actions*: the status bar's
  line and run pills, and the product header's ⋯ (`ProductHeaderControls`),
  whose menu is Copy workspace path and Manage repos → and nothing else. Items are `DropdownMenuItem` — `render={<Link/>}` or
  `render={<a/>}` when the action is navigation, which is how the app's last
  raw `<button>` outside the session view went away. The menu closes itself on
  activation, so these sites hold no `open` state at all; the trigger tints off
  `data-popup-open:` instead. **`ModelPicker`** (AFK-118) is one:
  a `DropdownMenuRadioGroup` of models (one of N, so a radio and its tick), an
  optional clear item above a rule, and an optional `DropdownMenuInfo` line.
  One control on three surfaces — the pre-session composer, the mid-session
  switch and the nine Settings rows — which is what `side` is for: it opens
  upward inside a composer and downward in a settings row.
- **`Popover`** when the panel is a *container*. The bell (`SessionsBell`)
  was the first, until AFK-685 removed it; its push switch (`PushToggle`)
  sat in a Settings card until AFK-978 moved it to the user menu, also a
  `Popover`, and to your own sheet on a phone. It is a row there: a bell,
  its label over a caption, and the switch, with a note in the caption's
  place and no switch where the browser can't take a push.
  The epic label editor (`EpicLabelEditor`, AFK-208, once the
  exploration's) has one small anatomy: one input, a line saying what
  leaving it empty does, Cancel and Save. It opens off the
  pill on its own line under the epic pane's header row, and writes through `PATCH
  /api/epics/[id]`. It is the only pill with an editor behind it: on a row
  the pill is the way to the epic.
  `TodoFilter` is the other: grouped multi-select is a container, not a list
  of actions, and it has its own anatomy (the bell's, before AFK-685) — a `border-b px-3 py-2
  text-2xs` uppercase section strip with flush checkbox rows under it.
  Which products is the
  switcher's scope, not a section (AFK-829): Activity's and Explorations'
  filters, which held only places, went with it.
  **Its trigger** (AFK-400) is the `ListFilter`
  glyph and `Filter` when nothing is on, plus the active count (`Filter 2`)
  when something is. It goes icon-only, keeping the count, only where the row
  has no room: the product Todos pane's column (`TodoFilter`'s `compact`).
  The trigger never names what is on; that is the removable chips beside it
  (`ActiveFilters`), and `Clear all`
  sits in the panel.
  The version panel (`ReleaseControl.tsx`, AFK-159) is a third, on the same
  strip anatomy: commit rows (on a hub the newest 50, then a muted
  `text-2xs` row saying how many older ones it leaves out, while the count
  above them counts every commit main is ahead, AFK-8984), the sessions
  list, a log tail, and a confirmation asked in place — the question and the answer in one panel.
  It is also the one popover that renders as a
  card: Settings shows the same panel, framed by the card rather than by
  strips, because a phone has no version string to tap.
- **`PreviewCard`** when the panel is a *glance at something you may not want
  to visit* — opened by pointing rather than by pressing, and answering a
  question the link itself raises. One site: `RefPreview.tsx` (AFK-136), the
  card behind a bare ref in prose. It is the only one of the three whose
  trigger is itself a link, which is what makes the primitive the right one:
  `PreviewCardTrigger` renders an `<a>` and takes `delay` / `closeDelay`, so
  the open-after-a-pause and the grace period that lets the pointer move onto
  the card come from the primitive rather than from timers of its own.

**`Combobox`** when the panel is a list to *pick one from* that a person may
search. One site: `WherePicker` (AFK-2857), the place an exploration
belongs to, whose trigger is a chip naming the place and whose search field
sits inside the popup. Down and Up move through the rows across the client
groups while focus stays in the field, so a row shows its highlight as
`data-highlighted:bg-accent` and the picked one as `data-selected:bg-secondary`
with its tick. The trigger and the popup are both named *Where this
exploration belongs*, since a combobox takes no name from what it shows.
Base UI focuses the field on a click or a key, and the popup on a touch, so a
phone's keyboard doesn't cover the list.

**No page's pane is a `Sheet`,** apart from two that open from the right at
every width: a move on Releases (`MoveSheet`, AFK-1660) and a place on
Deployments (`DeploymentsView`, AFK-5512). A pane is otherwise a column beside
its list at desk and a drill-in on a phone, as the Inbox's and Todos' are.
Backlog's was the app's first page-content `Sheet` (AFK-202/203) until AFK-986
made it a drill-in, and AFK-3593 retired Backlog. `Sheet` itself is otherwise
the switcher's and More's bottom sheets, a ref's preview on a phone
(`RefPreview`), and the Redirect sheet a person writes their words in
(`RedirectSheet`), which rises from the foot on a phone and sits at the side at
a desk. What a change is held to is the UX standard's *A thing a page lists
opens beside the page at desk*.

**The todo pane has no session tab.** AFK-244 gave a row with a live session a
`Details` / session tab pair (`BacklogSession`, `?session=`); TODO-73 took it
out, since a Do takes its todo to Activity and fifteen days of the UI usage
record found no view of it. A live session is opened from Activity.

**`TodoMenu`** is the todo pane's `⋯` as its own component (AFK-202), shared by
`TodoDetail` and its hosts so they cannot disagree. Every host
whose own press is Ready passes `withStart`, and its menu then leads with
**Start now**, or **Start anyway** while a need is unmet (AFK-254). A parked
card's pane does not pass it, since its ▶ Start is the same act. From the `hub` delivery that carried AFK-11146's change at 08:12 UTC on 30 Nov 2026, the todo's pane passes `fresh` where its press reads Revive, and its menu then leads with **Start a fresh Do**, under the needs line while a need is unmet. An Up next
card's pane passes `startNow` instead, which makes **Start now** its primary
press (AFK-3593). Backlog's
send items, Move below… and Pull its needs above it went with AFK-1272.

**`PlaceButton`** (AFK-1184, [ADR 0084](../../adr/0084-each-products-work-is-ordered-by-hand-as-roadmap-rows-and-the-ready-mark-retires.md); `ReadyButton` before it, AFK-254)
is the press in the todo pane's primary slot where its host passes `places`
(Todos and the todo on its own page, AFK-1098) and on a `YieldTable` row where
`placing` holds; an Up next card's pane passes neither, since its todo is in the order already. Its glyph is lucide `ListPlus`. Once the todo's row is in its product's order it
is pressed: `bg-primary-soft text-primary` with `aria-pressed`, and a press takes the row out. An iced row reads *Thaw row*. *Ice the item* and *Thaw the item* are `TodoMenu` items. There are
two looks:

- `pane` is the pane's one filled `sm` button, `Place` or `Place +N` with a
  `ChevronDown`, ghost `In your Plan` once placed. Since AFK-3594 it opens
  **`PlaceMenu`**, not a press: a `DropdownMenuLabel` naming what a press
  places (*Place in afk's Plan*, or *Place AFK-3590 Plan in afk's Plan* on a
  todo whose epic or milestone row it places), *At the top*, *After an item…*
  (a submenu of the placed items, *After AFK-1 Docs*), *At the end*, a
  separator, *Into a milestone* with each open milestone behind the `Flag`
  glyph, then *Comes with it* and its needs list where the press brings any,
  or *Take out of the Plan* once placed. It reads what it offers when it
  opens. The epic pane's Place is the same menu on the epic's item. Until the
  `hub` delivery that carries AFK-12885's change, a press a need refuses
  keeps `BlockPlaceButton`, disabled, on the epic pane, and the todo pane's
  button is disabled. From that delivery the menu is drawn whatever the
  item's needs, `BlockPlaceButton` is gone, and the menu lists a need that
  takes a decision apart from *Comes with it*, under *Needs a person's
  decision* with its word, then the line *Placed, it starts once a person
  decides each need marked here; placing leaves them as they are.*
  (`PlaceComesGroups`). From the `hub` delivery that carries AFK-12976's
  change, the label and the line follow what those needs wait on
  (`placeWaits`): beside a scheduled need too, *Needs a person's decision,
  or a set day* and a line ending *and each scheduled one's day comes*;
  with scheduled needs alone, *Comes back on the day set* and *Placed, it
  starts once each need marked here comes back on the day set for it, or a
  person surfaces it sooner; placing leaves them as they are.*
- `row` is a ghost `icon-sm` glyph, or an `xs` glyph `+N`.

With a `+N`, the pane and row looks become a split button: the main half is
`rounded-r-none`, and an `icon-sm`/`icon-xs` caret is `rounded-l-none`. The
filled caret's divider is an inset shadow, not a border. A translucent border
shows the ground through the `bg-clip-padding` fill as a gap. Do not put
`data-slot="button-group"` on the wrapper: `in-data-[slot=button-group]:rounded-lg`
in `button.tsx` puts every corner back. The caret opens a `DropdownMenu`
holding `PlaceNeedsList` (`ReadyNeedsList` until AFK-12885's landing), which
gives each need its ref, its title and, on a need that takes a decision, its
word in `text-warning`. Such a need also adds a `DropdownMenuInfo` line
(`PlaceWaitsInfo`).

**Its items are `TodoMenuItems`** (AFK-225), one list drawn with a set of
parts: `DROPDOWN_PARTS` under the `⋯`, `CONTEXT_PARTS` under a right-click.
The popovers its items open (Schedule…, an ask's reasons) are
`TodoMenuPopovers`, driven by one `asking` state its host holds, and they
anchor where that `⋯` is, or was, or on the row a right-click opened on.
On a stopped todo that is no hold, the host's `liftStop` adds **Lift the
stop** beside Thaw and Surface now (AFK-5674), titled *The sweep starts it at
its place in the order, when its turn and a slot come* where its placing is
queued, and *Nothing starts it until it is placed* where it isn't. While the
press is out the todo reads *Lifting the stop…* on every row that draws it
(`useTodoPress`), and the item takes no second press. On Plan every press
from a todo's menu, and Lift N stops, keeps its word after afk answers, until
Plan has read the write: the page reads Plan again with `?fresh`, which
waits up to 10 s for the kept reading to catch up, and each unfolded row
fetches its todos from it (AFK-5854), so a row never draws its old state
between the word and the new one. Upkeep's `⋯` on Plan,
and a phone's long press on it, add **Lift N stops** under *Change upkeep's
share…* while upkeep lists a stopped todo, reading *Lifting N stops…* while it
is out; it ignores `locked`, since a lift moves no row.

**`ContextMenu`** went off the Backlog row with AFK-1186, along with
Backlog's multi-select, its selection pane and its drag. Its sites now are
Plan's (AFK-1510, on Plan since AFK-3592): a row's right-click is the same item list as its
`⋯` (`RowMenuItems`, drawn with either part set), and a todo of an unfolded
row has `TodoMenuItems` with `CONTEXT_PARTS` under a `ContextMenuGroup`
headed by its ref and Open, read from its pane once the menu opens. On a
phone, where rows don't unfold (AFK-3148), Base UI's trigger opens a row's
and a milestone's on a long press, the same items as its `⋯`. A selected Plan row sits on
`bg-primary-soft/40` with an inset `--primary` bar on its left edge, its
14px tick box ahead of the handle, and the selection's moves are a floating
`--popover` toolbar at the foot of the page, desk only.

Menus are `--popover` (`#181825`, mantle — the extension's own
`dropdown.background`) — a step *darker* than the `bg-secondary` panels they
replaced — with padded, rounded items and no dividers between them. Use
`DropdownMenuSeparator` where a rule genuinely groups things. A preview card
takes that same ground, except while the todo it describes has a session on
it — then it takes the row's wash, above.
