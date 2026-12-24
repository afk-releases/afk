<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: local divergences from upstream shadcn" (62c2da96-f831-4502-8276-9a755b8b2c2b); change it there. -->

# Design system: local divergences from upstream shadcn

## Local divergences from upstream

Re-running `shadcn add <name>` overwrites these. Each is deliberate:

- **`button.tsx`** — every size variant is `h-11` below `lg` and the upstream
  height above it (`h-11 lg:h-8`, `size-11 lg:size-8`, …). Apple's 44pt
  minimum, the floor TODO-62 set for the session view. The text sizes
  (`default`, `xs`, `sm`, `lg`) also take `min-w-11` below `lg` and
  `lg:min-w-0` from it, so a short label such as a clip's *1×* meets the
  floor in both dimensions, its words centred (AFK-2442). From the `hub`
  delivery that carried AFK-14963's change at 03:34 UTC on 24 Dec 2026, the base classes also take
  `aria-disabled:pointer-events-none aria-disabled:opacity-50` beside
  upstream's `disabled:` pair, as `tabs.tsx` and `sidebar.tsx` do: a press
  locked with base UI's `focusableWhenDisabled` is drawn `aria-disabled`
  with no native `disabled`, and so dims and drops its hover fill as a
  disabled one does. No call site adds that dimming itself.
- **`segmented.tsx`** — afk's own, with no upstream: a row of exclusive
  choices that sets a form's value, where a tab list would switch panels.
  A base UI `RadioGroup` of `Radio` roots, so the arrow keys move the choice
  behind one Tab stop, drawn as a muted track (`bg-muted p-[3px]`) with the
  chosen one raised (`data-checked:bg-background shadow-sm`). The track is
  `flex flex-wrap gap-y-[3px]`, and each choice grows from one basis
  (`grow basis-11`, `lg:basis-0`) with no minimum width of its own, so a flex
  item's automatic minimum, its longest word, holds it (AFK-8423). The
  choices share the row equally where every word fits; where a word needs
  more than an equal share, that choice takes its word and the others share
  what is left; and where the words can't all fit, the row takes a second
  line between choices, never inside a word, and a line may hold one choice
  alone across the track. Each choice is `min-h-11` below `lg` and at least
  44 wide from its basis, and `lg:min-h-8` from it. Never give a choice a
  `min-w-*`: it replaces the automatic minimum that keeps the word inside.
  The model account dialog's Provider, Bedrock credential, Kiro credential
  and *How sessions reach afk's tools* (the tools mode) draw it, with the
  allow-list's *How it is reached* (AFK-2442), the connection dialog's
  *System* and the connections card's two *What for* rows (AFK-9810,
  AFK-9811); from the `hub` delivery that carried AFK-10867's change at 16:58 UTC on 27 Nov 2026, so does
  an Ask step's choice of two or three answers.
- **`radio-list.tsx`** — afk's own, with no upstream (AFK-10867): a list of
  exclusive choices one to a row, for an Ask step's choice of four or five
  answers, which don't fit `segmented.tsx`'s row on a phone. A base UI
  `RadioGroup` of `Radio` roots as `segmented.tsx` is, drawn as a bordered
  list (`divide-y`, `rounded-lg border`) with a dot that fills when chosen,
  the chosen row on `bg-primary-soft`; each row is `min-h-11` below `lg` and
  `lg:min-h-8` from it.
- **`input.tsx`, `select.tsx`** — same 44pt treatment on the field
  height, the select trigger and select rows. The select trigger's heights
  are minimums (`min-h-11` below `lg`; `lg:min-h-8` with `lg:py-1`, and
  `lg:min-h-7` with `lg:py-0.5` for `size="sm"`, so a one-line value keeps
  32px and 28px at the desk), and a long value wraps rather than stopping
  mid-word: the trigger is `whitespace-normal`, the value `min-w-0` with no
  `line-clamp-1`, and the text of each option drops the `whitespace-nowrap`
  and `shrink-0` upstream gives it, so an open list shows every option whole inside its own
  width. Both take `wrap-anywhere`, which breaks a word only where it is
  longer than the whole line, such as a long host name (AFK-10104). An
  indented option, such as a product under its client in People's *At*,
  indents by padding on the item (`pl-5`), never a leading space, so its
  second line stays indented.
- **`tabs.tsx`** — below `lg` each trigger is `h-11` and a horizontal list is
  `h-auto`, so a tab is 44pt inside the list's 3px padding and the list 50
  tall (44 where a call site passes `p-0`); from `lg` upstream's `h-8` list
  and `h-[calc(100%-1px)]` trigger (AFK-2089). The tab grows rather than
  claiming the list's padding, which would recolour its active border.
  The line variant underlines the active tab in `--primary` (mauve,
  `after:bg-primary`), where upstream uses `--foreground` (AFK-3752). That
  line is the trigger's `::after`, 3 to 5px below its box, so a list inside a
  sideways scroller either gives it room or hides it: SpendList's strip takes
  `pb-[5px]`, and a session's screen tabs hide it (`after:hidden`) and draw
  their own mauve bottom border flush with the bar (AFK-2857).
- **`switch.tsx`** — below `lg` its box is 44×44 and its track looks as
  upstream draws it (AFK-2089): `box-content`, the track as the padding box
  (16×30 content with the desk's 1px inset kept as `p-px`), inside a
  transparent border, 13px above and below and 6px at the sides (15 and 10
  for `size="sm"`), which the fill stays out of (`bg-clip-padding`) and a
  negative margin gives back. Whole pixels: a 12.8px border rounds down to 12
  in Chromium and leaves the box 42 tall. The focus ring rings the box. From
  `lg`, upstream's 32×18.4 track.
- **`dropdown-menu.tsx`** — same again on every item type
  (`min-h-11 lg:min-h-8`), plus `text-xs` for afk's density rather than
  upstream's `text-sm`. It also gains a part upstream has no equivalent for:
  **`DropdownMenuInfo`**, a plain block for the state a menu is *about* (the
  line's in-flight counts, a run command in mono, which model classified a
  todo and what it said). `GroupLabel` needs a `Group` to label and these
  label nothing, and being a plain block keeps them out of the item sequence
  so arrow keys skip past them.
- **`context-menu.tsx`** — `dropdown-menu.tsx`'s treatment exactly: every item
  type `min-h-11 lg:min-h-8`, `px-2`, `text-xs`, and a **`ContextMenuInfo`**
  that is `DropdownMenuInfo` under another name. The two files must keep
  agreeing, because one item list renders under either (see `TodoMenu`).
- **`dialog.tsx`** — the popup is a bottom sheet below `sm` and a centred panel
  above it; the scrim is a solid `black/60`, not a blurred `black/10`; the
  footer is a plain right-aligned row, not a full-bleed bar. This is the shape
  the hand-rolled overlays already had. From the `hub` delivery that carried
  AFK-13161's change at 18:33 UTC on 8 Dec 2026, `DialogContent` also makes the page beneath inert while
  its popup is mounted (`useInertPopupRef` in `inert-beneath.ts`): Base UI
  marks the page `aria-hidden` only, and Tab past the popup's last control
  reached it. Everything beside the popup's portal, and beside each ancestor
  up to `body`, is held inert, so the backdrop and Base UI's focus guards stay
  live; holds are counted per element, so two modals that overlap give the
  page back only once the last goes, and an element other code made inert is
  left as it was. From the same delivery, C4Frame's Full screen calls the
  same `inertBeneath` in place of its own loop.
- **`sheet.tsx`** — from the `hub` delivery that carried AFK-13161's change at 18:33 UTC on 8 Dec 2026,
  `SheetContent` makes the page beneath inert while its popup is mounted, as
  `dialog.tsx` does, since it is the same Base UI Dialog.
- **`card.tsx`** — `rounded-lg border border-border bg-secondary` rather than
  shadcn's ringed `rounded-xl bg-card`. afk's card has always been a bordered
  raised row; `--card` is the ground *beneath* those rows here.
- **`sidebar.tsx`** — five. The first three are forced rather than chosen,
  the fourth is copy, and the fifth is speed:
  1. **Static, not fixed.** Upstream renders a viewport-`fixed` container plus
     a spacer div to reserve its width. afk's shell is `h-dvh flex flex-col`
     with a full-width `StatusBar` as its last row, and a fixed sidebar would
     paint over that bar's left end — where the line pill lives. The container
     is a static flex column that animates its own width shut instead, and the
     spacer is gone with the thing it was spacing. The inner panel is pinned to
     `w-(--sidebar-width)` rather than `size-full` so the tree *slides* out
     rather than reflowing on the way. Narrowed to nothing, the box still
     holds every control, so collapsed offcanvas the container is `inert`
     from the start of the slide, out of the tab order and the accessibility
     tree (AFK-9905). Focus inside it as it shuts, or in a popup a control in
     it opened, goes once the state has changed to the header's *Show the
     sidebar*, or, where that can't take it, to the first control in the
     page that can, never the body. `useSidebarShut` closes the switcher's,
     the user menu's and the sidebar version's popups as it shuts.
  2. **44pt** on `sidebarMenuButtonVariants` (`h-11 lg:h-8` / `h-11 lg:h-7`)
     and on `SidebarMenuSubButton`, as everything else here.
  3. **No `Math.random()`** in `SidebarMenuSkeleton`. Upstream picks a random
     50–90% width per skeleton so a stack looks ragged; random values during
     render disagree between server and client, which is a hydration mismatch
     in an app that renders its chrome on the server. Fixed at 70%.
  4. **The toggle is named for what a press does now** (AFK-1991):
     `SidebarTrigger`'s sr-only name and `SidebarRail`'s `aria-label` and
     `title` read "Hide the sidebar" while it shows and "Show the sidebar"
     while it is hidden (`useSidebarToggleName`), in afk's voice and sentence
     case, never shadcn's "Toggle Sidebar".
  5. **No `:has()` class on the provider's wrapper** (AFK-14901): upstream's
     `has-data-[variant=inset]:bg-sidebar` is gone, since a browser checks a
     `:has()` around the whole page again on every change to the page, and
     afk never uses the inset variant. `page-wrappers.test.tsx` fails an
     element around a page that carries a `has-` variant or matches a
     `:has()` rule of `globals.css` outside `@media print`. A fresh
     `shadcn add sidebar` puts the class back, so take it out again.
- **`breadcrumb.tsx`** — `BreadcrumbLink` is `inline-flex min-h-11 -my-3`
  below `lg`, upstream's inline text above it. The 44pt floor is the usual
  reason; the **negative margin is the interesting half**. 44px is taller than
  the header's content box (a `text-lg` title in `py-3`), so a bare `min-h-11`
  pushes the phone header from 56px to 69px. The `-my-3` lets the tap target
  claim the padding the header already has instead of adding to it — measured
  at 390px, the header is 56.1px with the divergence and 56.1px without it,
  while the link is a full 44px either way.
- **`popover.tsx`** — none. `TodoFilter` passes `p-0 gap-0` at the call site
  because its panel is a flush list with its own headers, which is that
  site's business rather than the primitive's.
- **`preview-card.tsx`** — none, but it has no upstream to diverge from: the
  registry ships no `preview-card`, so it was written by hand against
  `popover.tsx` (see *What was installed*). Its one call site passes
  `gap-1.5` and a wash class, which `tailwind-merge` resolves over the base.

`SidebarProvider` also takes `className="flex-1 min-h-0 overflow-hidden"` at
its one call site, overriding the harness's `min-h-svh` — that is a call-site
override rather than a divergence, but it is load-bearing: without it the
provider claims a full viewport of minimum height and pushes the tab bar and
status bar off the screen.
