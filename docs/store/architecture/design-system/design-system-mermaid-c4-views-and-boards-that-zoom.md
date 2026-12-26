<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: Mermaid, C4 views and boards that zoom" (0b6da163-9d7f-4a34-9bc2-83449a9fc9b5); change it there. -->

# Design system: Mermaid, C4 views and boards that zoom

### Mermaid

`Markdown.tsx` renders doc diagrams through Mermaid, themed to Mocha in
`MERMAID_CONFIG`. Two things about it are load-bearing:

- **`theme: "base"`, not `"dark"`.** `themeVariables` are read by the `base`
  theme only — `dark` ignores them silently — so the whole palette has to be
  spelled out rather than nudged.
- **The variable list is long because each diagram type reads a different
  subset.** Four types appear in the doc store: flowchart, `stateDiagram-v2`,
  `erDiagram` and `sequenceDiagram`, and the block is grouped by which one
  consumes what. Nodes are `surface0`, subgraphs and composite states drop to
  `mantle`, borders are `surface1`/`surface2`, edges are `overlay1`.

Two markers escape `themeVariables` entirely: Mermaid writes `fill="white"` on
the `erDiagram` cardinality circles and `stroke="black"` on the sequence stick
arrowheads as presentation attributes inside `<defs>`. Black on this ground is
an invisible arrowhead, so `.mermaid-diagram marker` rules in `globals.css`
reassert the palette. Those two rules and `MERMAID_CONFIG` hold the same
literals and must move together.

**C4** (AFK-2427), the architect's views in Mermaid's own C4 syntax
(`C4Context`, `C4Container`, `C4Deployment`), reads none of
`themeVariables`. `MERMAID_CONFIG.c4` gives each element type its pair of
colours (`c4Colours`): people, containers and components on `surface0`
outlined `surface2`; a `System`, which on a context view is another afk
product, outlined `blue`; anything external on `mantle` outlined `overlay0`.
C4 draws its lines, their labels and its boundaries in a hardcoded
`#444444` and its arrowheads black, so `globals.css` lifts exactly that
default on an `svg[aria-roledescription="c4"]`: lines to `overlay1`, labels
and boundary names to `subtext1`, which clears 4.5:1 on `base`, boundaries to
`overlay0`. Only the default is lifted, so what a change marks keeps its
colour. A change's marks, `green` for what it adds and `peach` for what it
changes, are `UpdateElementStyle` and `UpdateRelStyle` lines added when a
card renders (`markDiagram`, in `architecture-views.ts` at a commit carrying AFK-15119 and in `architecture.ts` before it), never stored in the
document; so is the grey outline that draws the product's own `System` apart
from the others. `ArchitectureViews.tsx` draws them: one view at a time on
the architect's page, and each changed view before and after on an
Architecture change, side by side at `2xl` and a Before and After toggle below
it, 44pt below `lg`. The view switch (*Context*, *Containers*, *Deployment*) is a full-width track that wraps below `sm` (`flex w-full flex-wrap`), each button growing from a 44pt basis (`grow basis-11`) with no minimum width of its own, so none is narrower than its word and a narrow column takes a second line between buttons rather than cutting *Deployment* off: at 320 *Deployment* takes a line of its own (AFK-8423). From `sm` it is one inline row (`sm:inline-flex sm:flex-nowrap`), each button its own width. The key beside the view switch (*Another product* in
`--info`, *Outside <product>* in `--c4-outside`, the change's *Added* and
*Changed*) draws each outline as a short stroke, never a box, so it doesn't
read as a checkbox. Beneath every drawing is its view's parts table (from the `hub` delivery
that carried AFK-14989's change at 05:54 UTC on 24 Dec 2026, every drawing but an accepted
Architecture's page), the drawing's text alternative: a change shows the After's, folded to three rows
with *All N parts*.

**A C4 view zooms and moves** (AFK-3548, `C4Frame.tsx`), wherever
`ArchitectureViews` draws one; the client landscape keeps its own. The drawing
is drawn full size, its `svg` sized to its framed `viewBox`, inside a frame
that is a scrolling region named *Diagram* (*Diagram, before* and *Diagram,
after* on a change), taking Tab with afk's focus ring. The layer it moves, which
holds the drawing, is marked `data-pans`, and the accessibility check's
`overflow-320` reads it as a box that scrolls, so a part moved out of the frame
is never named cut off, while the frame's own controls are read against the
frame (AFK-4956). The frame fills the
window below its toolbar on a desk (`100dvh - 10rem`), and is full width and
392px tall below `lg`. It opens at the frame's width between 80% and 100% on a
desk, and at 80% below `lg` (`openScale`). A drag moves it, a pinch or ⌘ or
Ctrl with the wheel zooms it about the pointer, and with focus the arrow keys
move it and + and − zoom it; the wheel alone scrolls the page. A desk's
toolbar has −, the zoom as a percentage, +, *Fit the width* and Full screen;
below `lg` the frame carries Full screen at its top right and +, − and *Fit
the whole view* at its foot, each 44pt. Full screen is the frame with its
view switch and zoom, `fixed inset-0`, left by its button or Escape. On a
desk the whole view sits small in the frame's bottom-right corner, a picture
of the drawing, with what is in sight outlined in mauve. Each part with an
alias is a button named by the words drawn in it; Mermaid draws a deployment
node as a boundary with no alias, so a node is in the table only. A chosen
part, or the part with keyboard focus, wears a mauve ring (`.c4-ring`). On a
desk its row opens in a popover beside it (`--popover`, a popover's shadow):
its name, its type and technology and the boundary it is in, what it is, what
shows it exists, and *Its row in the parts*, which unfolds the table and
highlights the row. Below `lg` it is a sheet over the lower half with the
same shadow, adding *It talks to*, the lines the view draws from the part,
and the part moves into the upper half; Close, a swipe down or a tap on the
drawing puts it away. From the `hub` delivery that carried AFK-14989's
change at 05:54 UTC on 24 Dec 2026, a desk's chosen part opens in the Parts panel instead (`PartsPanel`
in `C4Part.tsx`, board *desk-part* of [the design](design:43297b4a-e612-4db2-a849-892b23af57d1@6)),
and no popover opens. The panel lies over the frame's right edge with a
popover's shadow, 360px wide or 45% of the frame where that is less
(`panelWidth`), so the drawing never reflows, in Full screen and on a
change's drawing as on the page. Its head holds *Find a part*, a labelled
search field, and Close. With a part chosen it shows *Chosen*, the part's
name, its kind and where it sits, its description cut to four lines with
*More*, *What shows it exists*, and *Its lines · N out, M in* with *It calls*
and *It is called by*, each line as "<part>, <label>, over <technology>"
(`partsOf` gives each part `calls` and `calledBy`). With none chosen, or
while words are searched, it lists every part with its kind, filtered by
name or kind (`findParts`), and choosing one chooses it. A chosen part the
panel or the frame's edge would hide moves into what is left in sight. The
toolbar's *Parts* (`aria-pressed`, from `lg`, before Full screen, its icon
alone once the toolbar folds to its second step) opens it listing every
part, and closes it. Esc or Close puts it away, and the overview sits left
of it. The phone's sheet lists both ways of the part's lines too. Either
links to a row (*Row in the parts*) only where the drawing has a table
beneath it: a first drawing under review, a change's drawing, the
Architect page's *First drawing* section once that drawing is answered. Where it sits is the caller's (`FrameView`), kept per
view, so a change's Before and After show the same place at the same zoom.

**The Architect page's drawing** (AFK-14987). From the `hub` delivery that
carried AFK-14987's change at 03:34 UTC on 24 Dec 2026, the Architect page draws its accepted views, or
a first drawing waiting for you, as the page's own drawing (`page` on
`C4Frame` and `ArchitectureDrawing`), above a `max-w-3xl` column. From `lg`
its toolbar sits at the top of the page, sticky while the drawing shows:
the view switch, each view with its count of parts, then −, the zoom,
+, *Fit the width* and Full screen, and Full screen shows the same toolbar.
Where one row can't hold it, it folds a step at a time (`useFold`): first
the counts hide, kept for screen readers (`data-fold-counts`); then the zoom
level hides and *Fit the width* is its icon alone; then what follows the
views (`extra`) takes a second row. Each step is undone when the row's width
changes. The frame is the main area's width less 16px a side, and runs from
under the toolbar to 12px above the foot of the box the page scrolls in,
whose height it measures through `data-page-scroll` (`usePageHeight`) rather
than a CSS size container, which would hold Full screen's `position: fixed`
to that box. A waiting first drawing's answer bar sits beneath that box, so
the frame ends above it. The key sits in the frame's lower left. Below `lg`
the frame is 400px tall, under the view switch. Its parts table sits beneath
in the column (`beneath`). From the `hub` delivery that carried AFK-14989's
change at 05:54 UTC on 24 Dec 2026, an accepted Architecture's page has no parts table, since the Parts
panel holds every part: below `lg` its parts lead the column as rows
(`PartRows`), *Parts · N* with *Find a part*, which puts a search field above
them, and a row for each part, its name, kind and two lines of its
description, a tap on which chooses the part in the drawing (`pick`) and
opens its sheet. A first drawing under review keeps every part in its table.

**How many shapes a row** (AFK-14969). From the `hub` delivery that carried
AFK-14969's change at 03:34 UTC on 24 Dec 2026, the frame tells its caller how many shapes a row of its
width holds: the most *n* whose framed row, 316*n* + 24px at 100%, fits at
80%, and never fewer than Mermaid's own four (`shapesInRow` in
`src/lib/c4-row.ts`). It tells this at once, then again only once its width or
Full screen has kept still for 200 ms, and a frame 0px wide, such as the hidden
half of the toggle, tells nothing. The caller keeps one count for the
Architecture (`useFrameViews`; from the `hub` delivery that carried AFK-14992's change at 05:54 UTC on 24 Dec 2026, a change's drawing keeps one for each way of *Only what changed*), so Before and After draw alike. While one of
its frames is in Full screen, the count and the view's place are that
frame's alone (`behindFull`). A new count clears where each view sat, so each
view redraws and opens afresh at the width of its frame. The frame adds
`UpdateLayoutConfig($c4ShapeInRow, $c4BoundaryInRow)` to the end of the
source, with one boundary a row past four shapes (`withRow`). A source that
sets its own `UpdateLayoutConfig` keeps it, and so does a whole Deployment view,
which draws as Mermaid lays it out (from the `hub` delivery that carried
AFK-14990's change at 05:54 UTC on 24 Dec 2026, one place is drawn `grouped` at the frame's count). Mermaid's C4 layout also wraps every row
at `screen.availWidth`, so a view drawn more than four a row is drawn `wide`:
`MermaidDiagram` reads that width as no limit while it draws
(`withScreenUnbounded`). A view drawn four a row keeps the screen's limit, as
in the page's column and on a phone. A redraw happens in place: the frame is
no longer keyed by its view, so Full screen stays across the view switch and a
new count. A chosen part is put away, and the moved layer stays hidden until
the new drawing is sized.

**The parts outside the product, grouped** (AFK-14988). From the `hub`
delivery that carried AFK-14988's change at 03:34 UTC on 24 Dec 2026, Context and Containers draw the
parts outside the product in two groups, wherever `ArchitectureDrawing` and
`ArchitectureChange` draw them, Before and After alike. The parts that call
the product sit above it, and those it calls sit beneath. A part is a caller
where its lines into the product's own parts are at least as many as the lines
from them to it, so a part with no line to the product sits above. The product's
own part is the `System_Boundary` at the drawing's top level whose label is
the product's name, or else its `System` part there (`ownPart`, in
`src/lib/architecture-views.ts` at a commit carrying AFK-15119). From the `hub` delivery that carried AFK-15034's
change at 10:03 UTC on 24 Dec 2026, where no part at any depth is labelled with the product's name, it is
the only `System_Boundary` at the top level on Containers, or the only `System`
there on Context (a `System_Ext` never counts), which the grey outline then
draws apart too (`ownAliases`); a view with two or more takes none. One writer writes the source (`writeView`), for a
pick of parts and lines, all of them by default. It puts each group in a
`Boundary(<alias>, "", "")` with an alias no part has, followed by an
`UpdateElementStyle(<alias>, $borderColor="transparent")`, so the groups draw
no box and no label, in the overview too. On Context it puts the product's
`System` in a third such boundary between them, since Mermaid lays out a
boundary's loose shapes before its child boundaries. Every other line, the
title and the style lines among them, stays where it was, and it writes no
`UpdateLayoutConfig`. The frame draws a grouped source (`grouped`) one
boundary a row at every count, so the callers never sit beside the product
(`withRow`). A view taller than its frame opens with the product's boundary, or
on Context its part, 16px below the frame's top (`opensOn`, `openTop` in
`C4Frame.tsx`). It finds a boundary by its label, since Mermaid gives a
boundary no id. A view that sets its own `UpdateLayoutConfig`, has no own
part, or is a whole Deployment draws as written.

**One place on Deployment** (AFK-14990). From the `hub` delivery that carried
AFK-14990's change at 05:54 UTC on 24 Dec 2026, the Architect page's Deployment view shows *Place* in its
toolbar after the views ([the design](design:43297b4a-e612-4db2-a849-892b23af57d1@6),
boards *desk-deployment* and *desk-place-menu*), where the view has more than
one place. It is a listbox (`PlaceMenu` in `ArchitectureViews.tsx`, on the
`Select` primitive): *All places* with the view's count of parts, then each
place with the count of parts inside it, nested nodes included. Below `lg` it
spans the width under the views, and as the toolbar folds it takes the second
row with whatever else follows the views. Each node at the drawing's top level
is a place, but one that holds only nodes and more than half the view's
parts, a wrapper such as a cloud platform around its accounts, gives its
nodes instead (`placesOf`, in `src/lib/architecture-views.ts` at a commit carrying AFK-15119). One place is drawn by
the writer (`placeView`): every part in the place, every part one of their
lines meets, drawn inside the nodes that hold it with nothing else of them,
and those lines only, grouped around the top-level node holding the place, so
outside systems sit above or beneath it. The frame draws it `grouped`, so it
takes the frame's count with one boundary a row, where *All places* draws the
whole view as written. A place taller than its frame opens with its node
16px below the frame's top (`opensOn: { node }`): Mermaid draws a node's
outline solid and gives it no id, so C4Frame's `nodeOf` finds the box of the
group labelled with the place's name that sits outside every part's id'd
group.
The frame keeps each place's view apart from the whole view's
(`useFrameViews`, keyed `deployment@<alias>`). The choice holds across a view
switch and in Full screen, and the page keeps it in the address as
`?place=<alias>` (`history.replaceState`), so a link opens that place; an
alias the view has no place for opens *All places* and drops `?place=` from
the address, adding no history step. While one place is drawn, the Parts
panel and a phone's rows offer only the parts it draws (`drawnOf`; from the
`hub` delivery that carried AFK-14991's change at 10:03 UTC on 24 Dec 2026, `keptOf` over the aliases
every drawing the page's frame takes carries as `kept`), so no
part chosen there lacks a box. Only the page offers it
(`onPlace`): a card's or a change's drawing of Deployment draws the whole view.

**Only its lines** (AFK-14991). From the `hub` delivery that carried
AFK-14991's change at 10:03 UTC on 24 Dec 2026, the Parts panel and a phone's sheet offer *Only its
lines* for the chosen part on the Architect page's drawing, a first drawing
under review's included, and in its Full screen
([the design](design:43297b4a-e612-4db2-a849-892b23af57d1@6), boards
*desk-only-lines* and *desk-1024*). A card's drawing and a change's don't
offer it (`onOnly` on `C4Frame`). The writer draws the chosen part, every part
one of its lines meets, each inside the boundaries and nodes that hold it, and
those lines only (`linesView`, in `architecture-views.ts` at a commit carrying AFK-15119). It groups them around the
product's own part where the drawing keeps it, else around the top-level
element holding the chosen part (`topOf`, as one place is grouped around its
node), and not where the source sets its own layout. So on Deployment each
part sits in the box of the place that holds it, whatever *Place* shows.
Pressing it puts the panel or sheet away, and the frame draws it `grouped`, at
the frame's count, under a view of its own (keyed `<view>~<alias>`, or
`deployment@<place>~<alias>`), opening on the part 16px below the frame's top
(`opensOn: { part }`). The part wears the chosen ring with no panel open
(`ringed`). The toolbar shows a chip after the views, or after *Place*:
*Only <part>'s lines*, the possessive from `possessive` in `hold-words.ts`
(`OnlyChip`). Below `lg` it sits above the frame with the views, and as the
toolbar folds it takes the second row with *Place*. Its ×, *Show every line*,
brings back the view where it was, with the part chosen and its panel open,
leaving the page's scroll as it was (`pick.quiet`). A view switch, or another
place chosen, drops it (`useOnlyLines`); Full screen keeps it. While it draws,
the Parts panel and a phone's rows list only the parts drawn.

**Only what changed** (AFK-14992). From the `hub` delivery that carried
AFK-14992's change at 05:54 UTC on 24 Dec 2026, `ArchitectureChange` (the Inbox's architecture
Amendment, the product manager's proposal pane and a permission prompt in a
session's transcript) shows a switch, *Only what changed*, beside the view
switch, or beside the view's name where the change touches one view, and it
is on when the change opens. On, Before and After each draw only the parts
the change adds, removes or changes and both ends of each line it adds,
removes or changes (`changedParts`, in `architecture-views.ts` at a commit carrying AFK-15119), with every line
between them and whatever boundary or node holds them, through the same
writer (`pickedView`, which calls `writeView` with the parts), grouped
around the product where the pick keeps the product's own part and drawn as
written where it doesn't. The marks are as on the whole view. Beneath the
frames it reads *The N parts this change touches, and the lines between
them.*, N counting the picked parts, Before's and After's together, a
boundary not counted (`touchedCount`). Off, the whole view draws. The
switch is kept for each view, and each way keeps its own place in the
frame. A first drawing, and a view whose change touches no part (a title or
style line alone), don't offer it. From the `hub` delivery that carried
AFK-14991's change at 10:03 UTC on 24 Dec 2026, while it is on, the Parts panel of Before and of After
each lists only the parts that frame draws (`keptOf` over `pickedView`'s
`kept`), where it listed every part of the view before.

**A board on a design's page zooms the same way** from the `hub` delivery that carried AFK-11928's change at 22:58 UTC on 4 Dec 2026 (`BoardZoom.tsx`), through arithmetic shared with C4Frame (`src/lib/frame-view.ts`, which takes each frame's bounds). The frame keeps its place and size, in a 1px `--border` rule tinted toward `--primary` once zoomed. The board zooms from its fitted size to 400% and, zoomed in, always covers its frame. At the desk its heading row ends with −, the percentage and +, then *Fit*, disabled at the fitted size; below `lg` only the percentage and a 44pt *Fit*, once zoomed in. ⌘ or Ctrl with the wheel zooms about the pointer, a drag moves a zoomed board, and a pinch on a board zooms it alone, while one elsewhere zooms the page. afk's clear layer over the sandboxed frame (`BoardLayer`) takes the gestures, and with focus + and − zoom, the arrows move and 0 fits; it is a group named by the board's title, with the focus ring inset. Its `touch-action` is `pan-y` at the fitted size and `none` once zoomed; it cancels a `touchmove` while two touches are down, and WebKit's gesture events, zooming by their `scale` on a Mac's trackpad. A board on the page is a picture: no clicks, hovers or text selection (AFK-11895's plan, Decided 6). From the `hub` delivery that carried AFK-13188's change at 18:33 UTC on 8 Dec 2026, the frame is `inert`, on the page and in full screen, so neither Tab nor a screen reader enters it: the layer is each board's one stop.

Mermaid's C4 also frames a drawing about 200px above its shapes and draws
each line's label half its width right of the line's middle. So
`MermaidDiagram` runs `frameC4` (`c4-frame.ts`, AFK-3512) on every C4 chart
before its `onDrawn`. Each label goes back onto its line, on a backing
of the nearest painted ground (`bg-card` on a card, `bg-background` on a
document or an Architecture change), at the point nearest the line's middle
where it covers no box's or boundary's text, no arrowhead and no label
already placed, shortest lines first; a box's body costs a quarter as much
to cover. Where nowhere along a short line is clear, as between neighbouring
boxes, the label goes onto two or three rows (AFK-3516). Every label and its
backing is then drawn after all the lines, marked `data-c4-label` with its
line's index, which is how the landscape's `makeLinesOpen` gathers a line's
label into its button. The `viewBox` is then drawn in to
`getBBox()` with 12px of room. A drawing with no layout yet, such as the
hidden half of the toggle, measures 0×0 and is left as Mermaid drew it. A
`ResizeObserver` frames it once it is shown, and calls `onDrawn` again then.

A chart in a document is the document's: `MermaidDiagram` takes the chart
text and its fence's class, and shrinks it to its container; only a C4 view's
frame sizes it otherwise. Until the chart
draws, and wherever mermaid refuses it, it shows the fence's source as the same
`<code>` a streaming message shows, so a landing reply steps once (AFK-765). (A needs-graph tab once drew one from code,
AFK-169; it was removed unused in AFK-245.)
