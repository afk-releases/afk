<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: what stayed hand-rolled, and why" (fa752f57-d74f-45c2-ae8d-74e3cf607104); change it there. -->

# Design system: what stayed hand-rolled, and why

## What stayed hand-rolled, and why

- `RefChip.tsx` — the inline ref-copy chip, which sits inside list rows and
  inside links. A text affordance, not a button. With `href` it is the link
  to the todo on its own page, where it stands alone.
- The card-shaped `<Link>` rows on the index pages — a link styled as a card.
  `Card` renders a `div` and has no `render` prop, so it cannot *be* the link.
- **`Splitter.tsx`** — the app's one draggable divider, and the reason
  shadcn's `resizable` was never installed: that block wraps
  `react-resizable-panels`, which owns the panels as well as the handle, and
  every seam here is a flex child of a layout its page already owns.
  `useSplitter` takes that seriously — it owns the size and hands back the
  divider, and the caller keeps its own panel. It holds the far side's floor
  at every width (AFK-8427): the size it draws is the size chosen, stored or
  starting, cut to what its container leaves past `otherMin`, and a
  ResizeObserver on the container cuts it again whenever the window narrows
  or a column opens beside the far side. The container is the panel's parent
  past any `display: contents` wrapper, which draws no box and measures 0.
  Only a drag, a key or a double-click stores a size, never what a cut gave,
  so the width a person chose comes back on a wider window, and the
  divider's `aria-valuenow` reads the size drawn. Where the container can't
  hold both floors, the panel keeps its own `min` and the page gives way by
  its own rule. The seams differ only in
  arguments: the docs tree, the todo master column, the Inbox list beside its
  item pane (AFK-4643: 300 to 720 px from 420 under `afk.inboxListWidth`, the
  pane never under 480; the list is a container its rows read, taking the
  phone's three-line row below 25rem), the explorations column
  (AFK-148, the todo column's bounds under its own key), the exploration
  details pane on the chat's other side (AFK-231, the same bounds from the
  end under `afk.explorationDetailsWidth`; each of the two adds the other
  column to its `otherMin` in the same render, the list counting Details at
  the width chosen for it (`useChosenSize`, which Explorations reads before
  either splitter and hands to Details') and Details counting the list as
  drawn, so as the page narrows the list gives way to 220 first, then
  Details, and neither divider narrows a column it doesn't border.
  Explorations is a container, and with an exploration open beside Details,
  below 802px of its own width, the list at its smallest, the chat at 360
  and Details at its smallest with the two hairlines, it shows one at a time
  at desk too: the session and Details fill the page, led by `‹ Explorations`,
  and closing Details or widening the page brings the list back), the product
  manager's conversation beside its stage (AFK-379, `afk.stageTranscriptWidth`),
  the session pane, a document's History, its versions beside the version
  picked (AFK-8092: 200 to 400 px from 272 under `afk.docHistoryListWidth`,
  the version picked never under 320, its `otherMin` counting the
  divider's 1px; History is a container, and below 521px of its own width
  it shows one at a time at desk too, a pick there a push and the version
  led by `‹ History`), the terminal drawer's height, and Activity's
  board-over-detail seam. That last one is why the spec carries an
  **`axis`** (AFK-127): `x` sizes a left/right panel with a `col-resize`
  hairline, `y` a top/bottom one with `row-resize`. Note `aria-orientation`
  names the divider rather than the split, so the `x` axis reads `vertical`.
  Every seam is `hidden lg:flex` — below `lg` these layouts stack or drill in,
  and there is no second panel to size. The UX standard's *A list beside the
  pane it opens is split by the shared divider* holds every list beside its
  pane to this divider.
- **The asset chip in prose** (`.prose-doc .asset-chip` in `globals.css`,
  worn by `AssetReference.tsx`) — what a stored PDF or text file renders as
  inside a markdown body, at prose scale rather than the composer's 24px tray
  pill. Written as CSS rather than as Tailwind on the element, which is the
  surprising half: the chip is an `<a>`, and `.prose-doc a` — mauve and
  underlined — outranks any single utility class the element could carry. It
  is `RefChip`'s register, a text affordance rather than a button, and its
  44pt-below-`lg` floor is spelled out in a media query because the primitives
  are not in play.
- **`ChoiceMark.tsx`** — a native radio or checkbox stretched over its whole
  label at opacity 0 (`CHOICE_INPUT`), with its mark drawn beside it as a
  peer: `RadioDot`, and `CheckMark`, which draws `ui/checkbox.tsx`'s box in
  each state (unchecked, checked with its `CheckIcon`, focus-visible,
  disabled), so afk draws one checkbox. The native input stays, so a form,
  the keyboard and a screen reader get a radio group or a checkbox as they
  expect, and Settings' fieldset disables it; and its box is the label's, so
  it meets the 44pt floor below `lg` wherever the label does (AFK-6858). A
  native input draws at the browser's own size whatever its classes, and the
  base UI checkbox primitive is no native input. The pool choice on Settings,
  New product's *Who runs it*, a tracker's *Anyone can read this tracker*,
  the allow list's *Methods allowed* and a git host's *Credential* wear it.
- `TabBar.tsx` — stacked icon-over-label tabs on the bottom edge. There is no
  primitive for this shape in
  the official registry; shadcn.io has a block for it, but that registry is
  token-gated (`401` without an account) and its design is the one afk already
  had.
