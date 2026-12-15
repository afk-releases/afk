<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "DESIGN.md" (996e92aa-1a1f-4f2c-a961-95218765c017); change it there. -->

# DESIGN

afk's design system, as the `afk:design` skill draws with it.

The code's own account, with every token's history and every divergence, is the [Design system](architecture/design-system.md) document. That one is canonical for what is built. This one is its drawing-sized summary.

**Keep the two in step.** A change to `src/app/globals.css`'s tokens, or to the shell (sidebar, header, tab bar), also changes the tokens block and the layout here.

> Category: an internal tool, with a dark theme only.
>
> afk is a personal code production line. A solo developer watches autonomous coding sessions work a ranked board of todos across several clients and their products, and answers what the sessions need. Bind every colour, size and radius to the tokens below.

## 1. Visual theme and atmosphere

- A quiet, dense, dark workbench in the spirit of a code editor. It is Catppuccin Mocha: one theme, with no light counterpart.
- The chrome is calm. Colour is spent on state (what needs you, what is working), never on decoration.
- It is built from shadcn/ui on Base UI. Anything interactive looks like a shadcn primitive: button, input, select, checkbox, switch, dialog, badge, tabs, dropdown menu, popover, sheet, tooltip or sidebar.

## 2. Colour

- **Surfaces climb the Mocha ramp:**
  - `--background` (crust) is the ground, and the sidebar;
  - `--card` (mantle) is panels and popovers;
  - `--secondary` (base) is raised rows.

  Borders are `--border` (surface0).
- **The brand** is `--primary` (mauve): the selected tab's underline, focus rings, primary buttons, and the active product's initial tile. `--primary-soft` is its tinted fill.
- **Two traps:**
  - `--muted` is a fill, not text. Muted text is `--muted-foreground`.
  - `--accent` is the hover grey, not the brand.
- **Status colours:** `--destructive` red, `--warning` peach, `--success` green, `--info` blue. Each has a 15% `-soft` fill.
- **Peach means "needs you".**
  - The Inbox count is a small peach number.
  - A row that needs you wears `--warning-wash`.
  - A row with a session working on it wears `--primary-wash`.
- **Kinds of todo** are glyph strokes only, read by afk from the todo's text and set by nobody (AFK-3404): feature green (`Sparkles`), defect red (`Bug`), debt yellow (`BrushCleaning`), proof teal (`SearchCheck`), research blue (`Microscope`). The mark is never a control and never in the tab order; the todo page's kind pill, a button, opens afk's reason.
- **People have colours of their own** (AFK-1036), the one place colour is spent on something other than state, on the user's call. Each person is one of eight Mocha accents that carry no state, picked from their id, so a person looks the same on every board: lavender, sky, flamingo, pink, teal, sapphire, rosewater and yellow (`--person-*`), with crust initials (`--person-foreground`). It fills their avatar, and colours their name above a message. Never mauve, peach, red, green or blue, which mean state.
- No raw hex outside the tokens block, and no gradients.

## 3. Typography

- Geist for everything. Geist Mono for refs (AFK-812), code, and counts that align. A design loads both with `<link rel="stylesheet" href="/fonts/geist.css">`, from afk's own design origin.
- **Small and dense on desk:**
  - body 14px (`--fs-sm`);
  - secondary text 12px (`--fs-xs`);
  - labels and chips 11px (`--fs-2xs`);
  - page titles 18–20px, medium.

  Nothing in the app chrome is larger than 20px.
- **Below the `lg` breakpoint (phone)** the scale steps up to Apple's Dynamic Type: body 17px, secondary 15px, labels 13px. The tokens block carries both.
- Weights are 400 and 500, and 600 only for a page title.
- Sentence case everywhere. No all-caps, except small pill labels and a pane's section heads.

## 4. Spacing and grid

- A 4px base: 4, 8, 12, 16 and 24.
- **On desk:**
  - the sidebar is 256px wide;
  - the page header is 56px high: the back, then the page title;
  - content panes are separated by 1px `--border` rules, not gutters.
- Controls are 32–36px tall on desk, and **44px below `lg`** (phone).

## 5. Layout and composition

**On desk (1440 × 900):**
- **The window:** the sidebar on the left, on `--background`. Then the page: a 56px header (the back, the title, and actions at the right), then a master–detail split. The list column is about 280–320px and the detail pane fills the rest, divided by a 1px rule. The panes scroll inside the window.
- **The sidebar:**
  - at its top, the switcher: the current client or product, with its tile;
  - then a flat list of the pages at that scope: Overview, Inbox, Plan, Activity, Releases, Deployments, Explorations; Journeys, Docs, Todos; the managers; Spend, Metrics, Audit, Settings;
  - at its foot, Terminal, then you: a round avatar with your initials on your person colour (drawn, never fetched), your name over your sign-in, opening the user menu above it (your roles, AFK-1037; notifications on this device; Sign out on a hub).

  Each row is 32px: a 16px lucide icon, the label, and a count right-aligned where there is one. The active row has a `--muted` fill and `font-weight: 500`. Hover is the same fill.
- **The status bar** is 32px high, at the foot of the window: pills, each a dot and a few words that open a menu upward: "7 working" (mauve), and, only while something holds work back, Held in peach ("Laurences-MBP paused · 181 waiting", "Incident AFK-1886 waiting" for an incident the sweep passed over (AFK-4027), or "2 holding work back"), then each product's runs; the model account meters and the version on the right (AFK-1274).
- **Settings** is a page at every scope: All clients, a client, a product. Under the header, a strip of tabs names the levels that apply, narrowest first (the product, its client, All clients), each a 20px tile and its name, the active one underlined in `--primary`. Below, a 176px list of the page's sections on the left (the active one on a `--muted` fill), and the cards in a 768px column beside it. Each card is the uppercase-head card anatomy, with its control at the head's right or beside its text.

- **Overview** is a dashboard at every scope (AFK-981), in a 1040px column rather than the 768px one, to fit four tiles. Three bands, each under an uppercase section head: *Now* (four tiles: Needs you, Working, Up next, Landed today; Up next counts Activity's Up next column at the scope and opens Activity), *This week* (four tiles: hands-off, lead time, Start to close, cost per done todo, each with a six-bar sparkline and its move on last week in green or peach; Start to close opens Metrics at Speed, the others at its top; on a phone, four rows in that order) and *Worth a look* (one card of rows, each a condition with a 16px warning or failure icon, when, and a link; "All quiet." with none). Tile figures are 20px, the chrome's ceiling, never Metrics' 30px. Every tile is a link into the page that owns its figure; Overview never acts. Below the bands, what the scope is made of: clients as rows at All, products as rows at a client, and at a product Goals folded to its first paragraph, Releases and Repos.

- **Plan** (AFK-3592, design 95ab0ce2 v7; the Roadmap before it) is rows: while an incident is open, the *Incidents* band first (AFK-4027, design 0dbcc285 v2): "Incidents · N" and "They start ahead of everything else", then each open incident, oldest mark first, with the incident badge, its epic's pill, its ref and title over its incident line, where it stands ("Working · 41 min" in `--primary`, else why it waits in `--warning` beside *Start now*), its done-by and its own bar, and no handle. While marked, an incident is in no item's unfolded rows or counts, and an item whose open work is all marked is left out until one is unmarked or closes. Then upkeep, your order, then the band *Proving*, then *Not placed yet* and *Iced* folded. A row where nothing can start and not only proofs are left, or whose proofs need open work outside it (AFK-8579), stays at its place in your order (AFK-4029, design a65a906f v2): its date muted, its bar the outlined waiting mark with no stub, and what holds it on a second line of its Todos, under the bar, muted and cut at the cell's edge (AFK-6133): "Needs" with the outside todo the schedule starts soonest as a ref chip and "+N" for the rest, else the state words of its todo that would start first. On a phone the line under its title reads the unbolded date and the bar, with the same lead beneath. Its columns are In your order, growing to at most 600px, Todos (220px, 200px below a 1168px page), Done by (84px) and the chart, which takes the rest and is never under 355px (AFK-6113, design 2bcd6571 v2). Below a 1168px page the chart yields first, to 260px, so with the sidebar open the item column keeps 330px at a 1280 window and, until the `hub` delivery that carried AFK-14029's change at 19:41 UTC on 15 Dec 2026, kept 266px from 1024 to 1216, where the page held at 960px and scrolled sideways (AFK-6342); from that delivery Plan draws its phone rows wherever its column is narrower than the least width of its desk grid (`planFloor` in `title-cut.ts`), and never scrolls sideways; a chart that narrow draws this week day by day and squeezes its weeks, unlabelled, into what is left. The chart is laid out from its cell's measured width: this week day by day, whole weeks more of days where days of 28 to 53px fit, then a column a week, labelled by its Monday ("23 Nov"), out to the week holding the last dated end of any placed row or incident, then Later, which holds only marks for work the schedule can't date. A brighter line and a faint fill mark where days give way to weeks. The head labels Now, each day with room by its weekday (a Monday with its date, "MON 16"), each week, and Later. Done by is the day a row's bar ends, however far off, and Later only where the schedule dates none of it; a row with some undated work keeps the end of its dated stretches, with an outlined mark in Later for the rest. Upkeep's stream runs to the chart's edge where it outlasts every row. A row is its kind's mark (a milestone's `Flag` and a journey's `Route` in `--primary`, each with its ref in mono; an epic's pill), its title as a link, wrapped to a second line where the column can't hold it and cut with "…" there (AFK-5951), as an unfolded todo's and a done todo's title is, its todos as the progress bar the epic page and Explorations draw (`EpicBar`, AFK-6133: done in `--success`, under way on Activity in `--primary`, not started grey, a proof counted by its state like any todo) followed by "N of M" in tabular figures, N the todos done and M those done plus those open, and a done-by date, muted in a band. On upkeep's row the share yields first (AFK-5740): the title and the share (the picker, or "20% of the starts" for a reader who doesn't steer) wrap in one box beside the chevron and the chip, so wherever the share can't sit beside the whole title it takes a line of its own under the title, and the title is cut only where its own line can't hold it. Upkeep's row keeps its todos by status in words (done, then running in `--primary`, ready in `--foreground`, waiting, and proofs in `--kind-proof`, each figure with its word, a status with none left out), at the desk and on a phone after its share, since it never ends and a bar out of a total would say nothing. A row where anything needs you wears a *Needs you* pill in peach (`--warning` on `--warning-soft`); there is no sub-line, no cost and no run-out line. A row's bar, and an unfolded todo's own bar, are stretches (AFK-3147): work solid `--primary`, a todo's landing drawn as the work it finishes, and a dashed `--primary` line where nothing runs. The key, in the toolbar, names every mark the chart draws: Running (solid), Nothing running (dashed), Waiting on a date or a need (outlined; "Waiting on a date, a need or room" while the product's next start waits for room in its cell, when every queued todo's bar and every row not yet begun is outlined, its hover saying the room it waits for, AFK-8086), and Started before today (the stub left of Now); on the desk it wraps within itself, so the cell and the pace keep the top right. An unfolded todo leads with its kind's mark and puts its size chip before its state. An unfolded row lists its todos in the order their words give: working, yours, Dos under way, queued by start, dated waits, needs, then a stopped todo, reading *Stopped by Laurence* or *Stopped*, beside Iced at the foot (AFK-5674). While a hold delays the product's first new start, a line under the toolbar says until when and why, with a link to Model accounts where the subscription pool holds it. Below `lg` it is a list (AFK-3148, AFK-3592): the Incidents band first while one is open, each row its badge, title and where it stands, with a 44pt *Start now* on one that waits; then upkeep, then your order, the bands and the folds, each row a 44pt handle, its mark and title wrapped with its date, bar and "N of M" as one link, and a 44pt `⋯`, with the pace in the header, or on a right-aligned row of its own beneath it with its full label where the terminal or the back leaves the header no room for it (below 24rem with one of them, 27rem with both; AFK-9831, design d6b93e27), and the hold line beneath; there is no chart, key, cell or costs.
- **Activity** (AFK-3593, design 95ab0ce2 v7) leads with *Up next*, before the two hold columns: the head of the order at the scope, as many cards as the slots of every cell the scope's products run in, plus two, in the sweep's list across products. An Up next card is the title, its kind's mark and ref with its place in the queue at the far end (*next*, *2nd*, *3rd*), and the item it starts with (an epic's pill, upkeep's chip, or a milestone's `Flag` or a journey's `Route` with the item's title); above a product, the product's name beside the item. It is outlined dashed in `--border` until it starts, a departure from every other card, whose outline is solid: the dash tells work no Do has touched from the cards with one on them, on a phone's stacked board and a scrolled desk; selected, it is solid `--primary` as any card is. A hold on the head's next start is said once at the top of the column, after `CirclePause`. Selected, the right-hand region gives three facts (In your Plan, Starts, Held by), then the item's todos by status and the todos left in Plan's state words; for an incident (AFK-4027), In your Plan is the incident badge and "ahead of every item", Held by is why the sweep passed it over, and the list is the open incidents, oldest mark first; the detail's primary button is *Start now*. On a phone Up next leads the stacked columns, four cards and then *N more*. From the `hub` delivery that carried AFK-11914's change at 20:42 UTC on 4 Dec 2026, each of the seven columns draws at most 40 cards, its header still counting the whole column at the scope, and a column holding more ends in the same *N more*, a `Button` (`variant="link"`, `size="xs"`) named for the list it ends (*12 more in Done*), which reads *Loading…* while the next 40 are read and hands focus to the first card it drew; Up next's phone foot is the same control.

- **A todo's own page** (`/todos/<ref>`, AFK-3451, design b3b6d42b v5) draws no card. The ref shows once, in the header with its mark, beside *Show in Todos* and the todo's acts. A main column holds the pill line, the title at 20px medium, the byline (*Filed by* · when · edited), the head's lines, the path, then the body and Done when, with prose at most 760px and centred. A side column on `--card`, behind a 1px rule, holds Details (owner, closed or waiting since, spend) and the sections the pane's foot holds: Epic, Needs, Needed by, Behind it, Mentioned in, Work, Attachments and Designs, each only where it holds something. It follows the page's own width, not the window's: 340px from a page of 64rem, and 420px from 88rem, so a 1680px window with the sidebar open gets 420px. Each column scrolls inside the window. Narrower, the side column's sections follow the main column. The panes beside lists keep the card.

**The back** leads every page header at every width: a 20px `ChevronLeft` and a muted 14px label naming the page you came from as its header names it, `‹ Inbox`, or `‹ AFK-976` for an entity's page. On a page arrived at cold it names the page's parent. A sidebar destination arrived at from the sidebar, the tab bar, More or the switcher shows none. It is 44px tall below `lg`, and the label truncates.

**On a phone (390 × 844):**
- a header with the back, where there is one, and the page title;
- a page's own controls, such as New client…, on a row of their own beneath the header (`PageHeader`'s `controls`);
- content at full width;
- Overview's bands stacked: Now as a 2×2 grid, This week as rows (the label and its move, the figure, a chevron), then Worth a look;
- a bottom tab bar of five tabs (an icon and a 10–11px label), each tab at least 44px tall, clear of the safe area: Inbox, Plan, Activity, Explore and More (AFK-3593: Plan took Backlog's tab, and More no longer lists it);
- More is a bottom sheet resting on the bar, headed by you (avatar, name, sign-in, a chevron), then the sidebar's other pages in its order. Tapping you turns it into your own sheet: a large avatar, your name and sign-in, and a card with *Notifications on this phone*.
- Settings' tabs scroll sideways, at 44px; there is no section list, and a card's stepper sits beside its heading.

**Lists** are cards on `--card` with a 1px border and `--radius-lg`, or flat rows divided by rules. A selected card has a 1px `--primary` outline.

**A session's transcript** follows the Claude Code extension's timeline for the agent's work: a 30px gutter of dots joined by a 1px rule. **People's messages are bubbles** (AFK-1038, on the user's call), with 18px radius:
- yours on the right, on `--bubble-mine` (dark mauve) with `--foreground` (AFK-1323);
- everyone else's on the left, on `--bubble-theirs` (surface0), with their name in their person colour (11px) above the first of a run and their 24px avatar beside the last;
- the last of a run has a tail, in the bubble's own fill;
- a centred 11px muted time above a run after a gap of ten minutes or more ("Today 10:12", then "10:18").

**A person's answer to a question card is their bubble** (AFK-1323), in their run, after the Questions row (which then shows no OUT). At its top an inset on the `-quote` fill quotes the question: its header (11px, medium), then the question written out in full, never cut short (12px, `--muted-foreground`). Under it a chosen option is italic, with " (recommended)" after it where it was the recommended one, and several are joined by commas; words typed into Other are upright, on their own line. Answers given elsewhere say so beneath the run, 11px muted: "In the Inbox", or "At the sitting". An origin's or a role's answer is never a bubble: it stays a muted row with Override, since an agent never looks like a person speaking.

A row naming who answered a card says their name in their person colour, or "you". Details' *Here now* lists each person with their avatar, a green dot and their role, "(you)" beside the reader; a phone shows the same as a stack of avatars in the session's header.

## 6. Components

- **Ref icon:** every ref wears an icon for what it names, in its colour (`RefIcon`): a todo its kind's glyph in `--kind-<kind>` (`CircleDashed` in `--muted-foreground` with no kind), an ask `ListChecks` in `--kind-proof`, an ask that carries a click op `MousePointerClick` in the same teal (AFK-10219), and a trust todo `Scale` in `--pill-yellow`, which are never read for a kind, a milestone the Roadmap's `Flag` in `--primary` (AFK-3404), an epic `Layers` on a solid tile in its colour with that colour's ink, a journey `Route`, an exploration `Compass` and a manager or a pass `UserRound`, each in `--foreground`. A ref that names nothing, or nothing the reader can see, has none. The icon's box is an `inline-block` with `overflow: hidden`, so it takes its baseline from its bottom edge.
- **Ref in prose (pill):** an inline block that never wraps: Geist Mono at 0.86em, line-height 1.5, padding `0 0.4em 0 0.32em`, radius 0.4em, fill `--border` at 60% (full `--border` on hover and while its hover card is open), the ref in `--primary` with no underline, and the icon about 1.1em square, 0.3em before the ref, in the ref's own line, its drop below the baseline and its size rounded to whole pixels (`.ref-icon-inline`), so it holds on the capitals' middle in Safari and Chromium at every pixel ratio. Chips, `NeedsMark` and a ref in a run of text place their icon the same way (AFK-2534). Until its kind is known the icon's slot is kept, empty, so the text doesn't move. A byline (Filed by, created by) draws the pill too, since it is a sentence, and so does every ref in afk's own lines and people's messages (`RefText`): inside a row that navigates the pill is no link of its own and takes the row's colour. A peer's name (afk/explore/AFK-1824) stays plain.
- **Ref chip (in a row, a table cell, a list or a header):** Geist Mono at 11px in `--muted-foreground`, such as `AFK-812`, led by a 14px icon 4px before it, with no pill. Nothing repeats: where the row already leads with the kind glyph for the same ref, or wears the epic's pill for the same epic, or is an Inbox row whose own glyph names the item, the chip shows no icon. On rows a todo in an epic keeps its kind glyph grey beside the epic's pill; in prose it is in its colour.
- **Count:** 11px tabular numerals. Peach for a needs-you count, `--muted-foreground` for a plain count.
- **Pill or badge:** 11px with `--radius-sm`, a soft fill and the matching foreground (such as `--primary-soft` with `--primary`). A badge on a row that can wear a wash takes the opaque `-badge` ground of its status instead (`--destructive-badge`, `--warning-badge`), so the words keep 4.5:1 on every wash.
- **Product tile:** a 20–24px rounded square with the product's initial in mauve, on `--primary-soft`.
- **Switch:** the shadcn switch. On is `--primary`.
- **Buttons:**
  - primary is a `--primary` fill with `--primary-foreground`;
  - secondary is `--secondary` with a border;
  - ghost is text only, with an `--accent` hover.
- **Icons:** lucide line icons, 16px in navigation and 14px inline, with `stroke-width: 2` in `currentColor`.
- **Money and limits:** spend is dollars at API list price, everywhere (Spend, Metrics, a pane's spend line). A share of a Claude subscription's limit appears in three places only: the status bar's meter, each subscription account's headline on Settings › Model accounts, and each member of a pool card at every level (All clients' Default pool, a client's and a product's Model accounts, AFK-2757), where its meter carries its ceiling as a `--warning` tick and its figure is rounded down, so it reads on the same side of its ceiling as the pick. All three are coloured by pace, where an even spread through the week would stand: neutral at or under it, peach up to 5 points ahead, red more than 5 ahead or at 100% (AFK-1024). The status bar's weekly bar carries a thin `--foreground` tick at pace, and its card says `Pace 54% · 8 points ahead`. The 5-hour meter is always `--info`, with no tick. Spend's service quotas keep fixed tones: neutral, peach from 75%, red from 95%.

## 7. Motion and interaction

- Keep it minimal: 150ms transitions on colour and opacity. No bounces, and no page-load animation.
- Every selectable row is a real link, so ⌘-click opens it in its own tab.

## 8. Voice

- Plain, exact British English.
- Name things as the user knows them. The pages are Overview, Inbox, Plan, Activity, Releases, Deployments, Explorations, Docs, Todos, Spend, Metrics, Audit and Settings. The roles are Product manager, UX manager, Tech lead, Ops manager, Security lead, Delivery lead and Architect.
- A control says what happens ("Switch on", "Start a pass"). An empty state says what will appear there, and when.
- No exclamation marks, no emoji, and no marketing tone.
- One possessive to a noun phrase, and any further relation said in words (AFK-1712): "In the order of its product", not "In its product's order"; "the mirrors on the cell's Zot", not "the cell's Zot's mirrors". Restructure the phrase rather than stacking "of"s. It is the rule every agent hears (`CHAIN_RULE`), and `agent-prose.test.ts` fails on a chain in the string literals and JSX text of `src/components` and `src/app`, and of the `src/lib` files the UX standard's *Applies to* names (`LIB_SCREEN_FILES`, AFK-5740), reading a template's substitution as a word, so `${target.name}'s Zot's` chains as it does on screen.
- Things written as things (AFK-3588): the verbs of people (owning, keeping, owing, wanting, knowing, deciding, saying, asking, waiting) are for people and for the agents who act. A todo, card, row, document, plan or run does what a thing does, in a plain verb (shows, lists, runs, adds, fails), or the copy names who acts. "When only proofs are left in an item, Plan moves the row to the Proving band, in the same order", not "An item whose open work is all proofs keeps its place, and its row drops to the foot". Restructure rather than fall back on the passive. Fewer uses of "its" follow: keep "its" only where it is the plainest word, never where it piles up or points back past another noun, which on a screen often means a noun that is not beside it, and where it sits in a phrase that holds another possessive, never swap it for "the X's", which builds the chains above. It is the rule every agent hears (`THING_RULE`), and on screens it is the UX standard's principle *Copy writes things as things*, which each change Verify reads new copy against. A `guards` test (`screen-its.guard.ts`) holds the number of "its" in each screen file to the count `src/lib/screen-its.json` gives the file, and a change that raises an entry gives it a reason, which the change Verify reads against the principle.

## 9. Anti-patterns

- No light theme, no gradients, no glassmorphism, and no drop shadows beyond a popover's. Paper is the one exception: from the `hub` delivery that carried AFK-13840's change at 19:41 UTC on 15 Dec 2026, a printed document is ink on white, its print tokens (`--print-*` in `globals.css`) Catppuccin Latte's greys with Mocha's crust as the ink, and a diagram on it keeps its drawn dark ground.
- No Inter or Roboto, and no serif display faces.
- No left-border accent cards, no emoji as icons, and no big-number hero tiles.
- No greyed-out navigation: an item that does not apply at a scope is hidden.
- No explanatory or "new" labels inside the product's UI.

## Tokens

Copy this block into a design's `design.css`, and write no raw hex outside it. It is copied from `src/app/globals.css`.

```css
:root {
  color-scheme: dark;
  --font-sans: "Geist", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --fs-3xs: 0.625rem; --fs-2xs: 0.6875rem; --fs-xs: 0.75rem; --fs-sm: 0.875rem;
  --fs-base: 1rem; --fs-lg: 1.125rem; --fs-xl: 1.25rem;
  --radius: 0.5rem; --radius-sm: 0.25rem; --radius-md: 0.375rem; --radius-lg: 0.5rem; --radius-xl: 0.75rem;

  --background: #11111b;          /* crust: the ground, and the sidebar */
  --foreground: #cdd6f4;
  --card: #181825;                /* mantle: panels, popovers */
  --card-foreground: #cdd6f4;
  --popover: #181825;
  --popover-foreground: #cdd6f4;
  --secondary: #1e1e2e;           /* base: raised rows */
  --secondary-foreground: #cdd6f4;
  --muted: #1e1e2e;               /* a FILL, never text */
  --muted-foreground: #a6adc8;    /* muted TEXT */
  --accent: #1e1e2e;              /* hover grey, NOT the brand */
  --accent-foreground: #cdd6f4;
  --border: #313244;              /* surface0 */
  --input: #313244;
  --primary: #cba6f7;             /* mauve: the brand */
  --primary-foreground: #11111b;
  --primary-soft: #cba6f722;
  --ring: #cba6f7;

  --destructive: #f38ba8; --destructive-soft: #f38ba826;
  --warning: #fab387;     --warning-soft: #fab38726;   /* peach: "needs you" */
  --success: #a6e3a1;     --success-soft: #a6e3a126;
  --info: #89b4fa;        --info-soft: #89b4fa26;
  --destructive-badge: #332330;   /* a badge on a row that can wear a wash: destructive-soft over --background, opaque */
  --warning-badge: #34292b;       /* the same for peach (Journeys' "Waiting for you") */
  --status-foreground: #11111b;   /* text on any status fill: globals.css's four --<status>-foreground, all crust */

  --primary-wash: #36314a;        /* a row with a session working on it */
  --warning-wash: #46393e;        /* a row that needs you */
  --success-wash: #364143;

  --bubble-mine: #403652;         /* your bubble: mauve 25% into crust, solid */
  --bubble-mine-quote: #2b2539;   /* the question an answer of yours quotes */
  --bubble-theirs: #313244;       /* everyone else's bubble: surface0 */
  --bubble-theirs-quote: #232332;

  --kind-feature: #a6e3a1; --kind-defect: #f38ba8; --kind-debt: #f9e2af;
  --kind-proof: #94e2d5; --kind-research: #89b4fa;

  /* A person's colour, picked from their id: their avatar's fill, their name's ink */
  --person-lavender: #b4befe; --person-sky: #89dceb; --person-flamingo: #f2cdcd; --person-pink: #f5c2e7;
  --person-teal: #94e2d5; --person-sapphire: #74c7ec; --person-rosewater: #f5e0dc; --person-yellow: #f9e2af;
  --person-foreground: #11111b;   /* initials on any person colour */
}

/* A phone board (390 wide) is below lg: the type steps up. */
.phone {
  --fs-3xs: 0.75rem; --fs-2xs: 0.8125rem; --fs-xs: 0.9375rem; --fs-sm: 1.0625rem;
  --fs-base: 1.0625rem; --fs-lg: 1.25rem; --fs-xl: 1.375rem;
}
```

A phone board puts `class="phone"` on its `<html>` element.
