<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: navigation, the sidebar harness" (be255e6b-26d8-48d0-a313-46f089079c60); change it there. -->

# Design system: navigation, the sidebar harness

## Navigation: the sidebar harness

TODO-87 and TODO-85 landed together, because they were one duplication seen
from two ends — seven longhand copies of an active-row rule owned by nobody.
`SidebarMenuButton` owns it now, at every site.

**Two shapes, not three.** The old `md–lg` icon rail is gone:

- `< md` — `TabBar.tsx`, a bottom tab bar (AFK-836): Inbox (`Inbox`,
  AFK-685), Plan (`ListOrdered`, in Backlog's place since AFK-3593), Activity, Explore (the rail's Explorations
  with the label cut to fit) and More (`Ellipsis`). Five tabs, each `flex-1`
  between `min-w-11` and `max-w-16`, are 64pt each at 320pt, so the bar
  carries no horizontal padding. The Inbox's count, at the switcher's scope,
  is the bar's one number — a peach badge on its icon, the only badge
  anywhere for what needs you. No tab carries a demo dot: a ready kick-off is its
  Kick-off chip on the switcher's row. A newer, installing or failed build is a
  dot on More, and on Settings inside it. The four page tabs keep the scope a
  path named (AFK-829). **More** is a bottom `Sheet` resting on the bar, which
  stays above its backdrop so another tab is one tap away and More shuts it:
  you first (`YouRow`, AFK-978), then Overview, Releases, Deployments (AFK-5512), Journeys (AFK-1856), Docs, Todos,
  the managers (marked *Off* where off), Spend, Metrics, Audit (AFK-1999) and Settings at the scope, in the
  rail's order and hidden where `pageAtScope` hides them on the rail. Tapping
  you turns the same sheet into your own (`YouSheet`): a large avatar, your
  name and sign-in, and a card holding `PushToggle` as *Notifications on this
  phone*, with Sign out under it on a hub. Shut, it is More again next time.
  More lights over any page it holds. **The switcher** is
  `PhoneSwitcher` in `Switcher.tsx`, a bar above every page naming the client
  over the product, which opens the rail's own list (`SwitcherList`) as a
  bottom sheet. Clients and Settings were tabs until AFK-836: Clients is
  Overview at All now. The terminal button in `PageHeader` (AFK-275) stays a
  header button rather than a tab: the rail's foot opens the terminal at
  `lg`, and below `md` there is no rail.
  `Sidebar`'s own answer here is a `Sheet` drawer, which costs a tap and
  moves the target to the far corner; the ecosystem's phone pattern is a tab
  bar, so the harness simply does not render below `md` and this does.
  `NavRail` and `TabBar` are separate files for that reason.
- `≥ md` — `NavRail.tsx`, `collapsible="offcanvas"`: the switcher, then a
  flat list of pages at its scope (AFK-829). `SidebarTrigger` sits at the
  head of `PageHeader`, and ⌘B does it without aiming. Collapsed, the
  sidebar's container is `inert`, so Tab from the page's start lands first
  on *Show the sidebar*, and focus inside it as it shuts goes there
  (AFK-9905; *Local divergences from upstream shadcn*). `defaultOpen` is read
  from the `sidebar_state` cookie in the root layout, which is why that
  layout is `async`. Seeding it client-side would render the sidebar open and
  snap it shut after hydration, on every navigation.

**The switcher and the flat sidebar** (AFK-829, epic AFK-828). The scope is
All, one client or one product, and it is in the path: `/activity` is All,
`/c/<client-slug>/activity` and `/p/<product-slug>/activity` are scoped.
`ScopeProvider` reads it from the path for the whole chrome; `src/lib/scope.ts`
is the one spelling of paths, pages and what each scope holds.

- **The switcher** (`Switcher.tsx`, a `Popover`) sits under the wordmark, a
  48px trigger showing the scope's owner over its name. It lists All clients,
  then each client in bold with its live products indented under it, a find
  box at the top, and **New client…** at the foot (the existing
  `NewClientDialog`). Each row carries its Inbox count in peach: a product its
  own items, a client its products' total, All everything, including items
  with no product. The trigger shows no count. A ready kick-off's green *Kick-off*
  chip is on its product's row. The current row is `bg-muted` with a check.
  Picking a row keeps the page you are on (`pageHref`).
- **The items**, in groups split by a border: Overview, Inbox,
  Plan (AFK-3592, lucide `ListOrdered`; the Roadmap before it, AFK-1185), Activity, Releases (AFK-1659), Deployments (AFK-5512), Explorations | Journeys
  (AFK-1856, the Route mark a journey's ref wears), Docs, Todos | *Managers* (a `SidebarGroupLabel`): Product manager, UX manager,
  Tech lead, Ops manager, Security lead, Delivery lead, Architect (AFK-2427) | Spend, Metrics,
  Audit (AFK-1041), Settings (AFK-978). Settings is a page of the scope (AFK-980): `/settings`,
  `/c/<client>/settings`, `/p/<product>/settings`.
  An item that isn't at the scope is **hidden, not greyed**: Docs at All, and
  Plan, Journeys, Todos and the managers below product scope; at All the
  Journeys/Docs/Todos group goes with them. A manager that is off still shows at product scope, with an
  *Off* pill.
- **The foot** is the version string (`md`–`lg` only), the terminal button
  (`lg`+), then **you** (`UserMenu.tsx`, AFK-978): a `PersonAvatar` of your
  initials on your person colour (AFK-1036, *Person colours*; drawn, never
  fetched), your name over your sign-in,
  and a `ChevronsUpDown`, a `Popover` trigger opening above it. The menu is
  what belongs to a person or a device: a head repeating you, then
  *Your roles* (each role and approver group with where it's held, and a caption saying where they came from, AFK-1037), then `PushToggle` as *Notifications on this device*, then on a hub *Sign out*, an
  `<a>` to the front door's `/oauth2/logout` that first clears your composer
  drafts from this browser (`clearPersonDrafts` in `src/lib/drafts.ts`,
  AFK-3092), waiting up to a second on their files in IndexedDB. Who you are is read on the
  server in the root layout (`whoYouAre`, `src/lib/you.ts`) and handed down by
  `YouProvider`, so the row paints with the page. You are the person the
  proxy named (`PERSON_HEADER`, `person:<id>`, AFK-1036): on a hub, the
  display name and email the verified ID token carried; on the dev server its one
  person, `configuredUser()` with the tailnet's `DisplayName`
  (`configuredUserName`), else the login; with neither a tailnet owner nor
  `AFK_USER`, the macOS account's name (`id -F`), signed in *on this Mac*.
  A hub's person with no role gets none of this chrome: the root layout
  draws `/no-role` bare (who you are, that you hold no role, which Admin to
  ask, Sign out).
- **The badge** on Inbox counts the current scope, with items that have no
  product counted at every scope. Explorations keeps its own count.
- **A page that isn't at a scope** (`NotAtScope.tsx`) stays put and says why,
  listing where to go: Journeys, Todos and the managers at All or a client, and
  Docs at All.
- **Settings by scope** (AFK-980, `SettingsScreen.tsx`). One screen at three
  levels: `AllClientsSettings`, `ClientSettings`, `ProductSettings`. Above a
  scope, a strip of tabs (`nav[aria-label="Settings for"]`, `data-nav-place`)
  names the levels that apply, narrowest first (`settingsTabs` in `scope.ts`);
  a level above is a path under the scope you are at
  (`/p/<product>/settings/client`, `…/all`), so the switcher stays. The tabs
  are links at 44px, each a 20px tile and the level's name, active with a
  `border-b-2 border-primary` underline as the screen tabs' are; the All
  clients tab carries the version dot. Beside the cards, at `lg`, a 176px
  section list read off the cards: a `SettingsCard` with an `id` is a
  section (`data-section`), named by its label or by `section` where the
  label carries a count. An anchor in the path lands on its card once it has
  drawn, and is held there while the cards above it finish, until the
  reader scrolls. That landing is `useHashLanding` (`hash-landing.ts`),
  which Metrics uses too, so a link into a section from another page, such
  as Overview's Start to close to `#speed`, reaches it after a client-side
  navigation (AFK-2374). An anchor a section was once known by lands on
  the section by its new name, which replaces it in the address bar with no
  history step: `#claude-accounts` is `#model-accounts` (`RENAMED`,
  AFK-8560). Cards sit in a `max-w-3xl` column in a `max-w-5xl` row. On
  a phone the tabs scroll sideways and a stepper sits in its card's head.
  The ref prefix is a card, `RefPrefixCard`, no longer a chip in the
  client's and product's headers. It reads only: a session rotates it
  (TODO-73).
- **Overview's dashboard** (AFK-981, `OverviewDashboard.tsx`). `ClientsView`
  (All), `ClientView` and `ProductOverview` each read `/api/overview` at their
  scope (`useOverview`, AFK-979's read) and draw `OverviewBands`: *Now*, four
  tiles; *This week*, four (hands-off, lead time, Start to close and cost
  per done todo, from `yardsticks`); *Worth a look*, one card of rows or
  "All quiet.". Start to close is line speed's figure, worded as Speed's own
  tile words it (`tileSpeed` and `durationDelta` from `MetricsView`), and its tile and row open Metrics at `#speed`, the others
  at its top (AFK-2374).
  The column is `OVERVIEW_COLUMN`, `max-w-[1040px]`, wider than the
  `max-w-3xl` shell to fit four tiles, and a tile's figure is `text-xl`
  (20px), the chrome's ceiling, not Metrics' `text-3xl`: both departures
  from the shell, on purpose. A tile is a `section` whose heading and figure
  are one `Link`; Needs you's line carries a second, to Explorations. This
  week's tiles reuse Metrics' `Sparkline` and its tones (`text-success` the
  good way, `text-warning` the other); below `lg` they are rows instead.
  `lookRow` words a condition and says where it is dealt with: on a product's
  own Overview, Releases for an environment or a delivery, and `#repos` down
  the page for a landing, a run or a checkout (AFK-1661). Below the bands,
  rows on one grid (`ROW_GRID` in `ClientsView.tsx`): clients at All,
  products at a client (archived ones muted, after the live ones), and at a
  product Goals (`AskCard folded`, its first paragraph with Show all), the
  Releases card (`ReleasesCard`, AFK-1661), then the Repos card whole. The
  Workspace and Measures cards are gone, and so are Epics in flight since
  afk fb5a4043 (AFK-6134, 9 Nov 2026), which left Plan the one list of
  epics.
- **A page's own controls** (New client…, New product…) are `PageHeader`'s
  `controls`: beside `actions` at `lg`, and below it on a row of their own
  beneath the header, so the back, the title and the global buttons keep the
  header at 320pt (AFK-981).
- **Spend and Metrics follow the scope** since AFK-830, at `/spend`,
  `/c/<client>/spend`, `/p/<product>/spend` and the same for metrics. Spend
  at a client or product opens on the account `leadAccountAt` gives at the
  scope's own level: the one its pool picks for new work now (AFK-2754), or
  the first in its pool where every one is held, the account Overview reads the
  scope's spend on too (AFK-5269). Its switcher offers the pool's accounts
  and any other with the scope's spend that week (AFK-2757). It leads with what the scope
  spent that window, in dollars. At a client that is its products and its
  own client-wide sessions, the latter on a by-product row named
  "<client>, client-wide" (AFK-914). Metrics has no picker of its own: the
  switcher is the one place control.
- **Spend is dollars only** (AFK-914): a headline total, each kind's dollars,
  day bars and product bars scaled by dollars, and rows ranked by dollars. It
  has no limit bar and no percentage, and colour on it means kind and nothing
  else. A Claude subscription's share of its limit shows in three places only:
  the status bar's meter, each reporting account's headline on Settings ›
  Model accounts (`AccountWindows` in `AllClientsSettings.tsx`), and each
  member of the pool card at every level (`PoolCard.tsx`, AFK-2757). That
  headline is the 7-day % at `text-xl` in the gauge's tones, its reset, and
  the 5-hour window beside it. A Kiro seat reports one window, its month of
  credits, so its headline reads *Monthly credits* with that month's reset,
  and the status bar's meter reads *Credits* (AFK-6742). A pool member's is the same, its figure
  rounded down (`figureBeside`) so it reads on its own side of its ceiling,
  with the ceiling as a `--warning` tick on its meter. A headline dollar figure under $10 keeps its cents
  (`formatSpendUsd`).
- Each manager is a page of its own at product scope since AFK-832,
  `/p/<product-slug>/product-manager`, `ux-manager`, `tech-lead`,
  `ops-manager`, `security-lead`, `delivery-lead` and `architect` (`ManagerView.tsx`), on
  or off. Todos is
  `/p/<product-slug>/todos` since AFK-833, and Journeys `/p/<product-slug>/journeys`,
  a journey's page `/p/<product-slug>/journeys/<ref>`, since AFK-1856. Overview is `/` at All (titled
  Overview since AFK-981), `/c/<client-slug>` and `/p/<product-slug>`, and Docs is
  `/c/<client-slug>/docs` and `/p/<product-slug>/docs`, since AFK-834; the
  old `/clients/<id>` and `/products/<id>?tab=…` only redirect there (308). A
  todo's own page, `/todos/<ref>`, and a session's, `/sessions/<id>`, hold
  their owner's scope (`HoldScope`). That is what moves the switcher when you
  open a link to a todo, a session or a doc.

Nothing in the sidebar collapses but the sidebar itself. The provider's
cookie is that one fact; the per-client twisties went with the tree.

**The doc tree uses the same parts.** `NavRail` and `DocTree` (Docs at a
client or a product, one tree since AFK-834) render `SidebarMenu` /
`SidebarMenuItem` / `SidebarMenuButton isActive`, over `docTree` in
`doc-tree.ts` (AFK-1975). The doc tree keeps its `onClick` handlers — its rows are
buttons, not links, so no `render` prop. It sits inside the app-wide
`SidebarProvider` and so needs no provider of its own. This also gave it the
`<ul>`/`<li>` semantics it lacked.

**How the doc tree nests and folds** (AFK-1975, design e3434b63). Each part
of a folder path is a folder row of its own, labelled by its own name
(`lifecycle`, not `architecture / sessions / lifecycle`), with its children
in a nested `<ul>` drawn only while it is open. At every level subfolders come
before documents, each by name, case-insensitively. A folder row is a
`SidebarMenuButton size="sm"` (44pt below `lg`, 28px at desk) carrying
`aria-expanded`, with a 14px `ChevronRight` in a 16px box that turns 90° when
open, and the count of every document beneath it at any depth in 11px muted
numerals; its `aria-label` reads the count as words ("architecture 78
documents"). Each level is inset 20px, and a document row one level further,
so a title lines up with the folder names beside it. There are no folder or
file icons and no indent guides. Every folder starts closed, and which are
open is not remembered between visits. The folders above the selected
document open once for each newly selected document, whether a `?doc=` link,
a `doc:` link in another document or the tree selected it, and its row scrolls
into view (`block: "nearest"`). Nothing else opens or closes a folder but its
own row: selecting a document or a re-read of the list leaves the folds as
the reader left them.

**A document's row is its title over its description** (AFK-1970, design
d4054173, `DocRowText` in `DocTree.tsx`). At desk each is one line, cut, the
title at 12px and the description at 11px muted, in a tree column that starts
at 320px (`afk.docsTreeWidth`; the splitter still lets a reader take it from
180 to 420px). Below `lg` the tree is a bordered card of rows divided as a
list's are, each with a trailing `ChevronRight`: the title, at 15px, wraps to
two lines before it is cut, and the description, at 13px muted, takes what is
left of three lines, measured from the title as rendered (a `ResizeObserver`
on it), so one line under a two-line title and two under a one-line title. A
document with no description shows its title alone. From the `hub` delivery that carried AFK-14943's change at 00:48 UTC on 24 Dec 2026, an artefact whose sources have changed leads that second line with *Sources changed*, a `TriangleAlert` in `text-warning`, before its description (`sourcesChanged` on `DocRowText` in `DocTree.tsx`), so such a row with no description shows the mark alone. The open document shows
its description in full under its title, before the byline (`DocDescription`
in `DocByline.tsx`), on the Docs page and in an exploration's document pane.

`render={<Link/>}` is how a menu row becomes a link — Base UI's `render` prop,
the same mechanism `DropdownMenuItem` uses. Note this is available on Base UI
components generally; it is **`Card`** that has no `render` prop, being a plain
`div`, which is why the index-page card-links are still raw.
