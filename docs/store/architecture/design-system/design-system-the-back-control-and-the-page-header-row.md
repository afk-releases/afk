<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: the back control and the page header row" (dfce9ba6-3d7f-497e-a3e5-9be14832b3ff); change it there. -->

# Design system: the back control and the page header row

## The back

`PageHeader`'s leading slot is `BackControl` (AFK-984), at every width: a
lucide `ChevronLeft` and a label, `‹ <name>`. It is `h-11` below `lg` and `h-8`
above, `text-sm` muted, with a `hover:bg-muted` ground. The label truncates and
never wraps. The breadcrumb trail (TODO-86's `Breadcrumb`, its `Crumb` type and
the phone's 32pt chevron) went with it, and so did the `breadcrumb` primitive.

- **Arrived at from inside afk in this tab**, it is an `<a>` to the page you
  came from. A plain click is `history.go` back to that entry, so the selection
  comes back with it; a ⌘-click opens that page in a new tab. It is named as
  that page's header named itself.
- **Arrived at cold**, it is a `Link` to the page's `parent` prop.
- **A sidebar destination has no `parent`**, so arrived at cold or by place it
  renders nothing.
- **A page names itself** for the pages arrived at from it by `place`, else its
  plain-text title, else `tab`. An entity's page passes its ref (the session
  page, the todo page, whose title is the ref).

`src/lib/back.ts` keeps the record, described in the UX standard's *Navigation and the page header*.
A container whose clicks navigate by place carries `data-nav-place`: the rail,
the tab bar, More, both switchers and the user menu.

**Who yields when that row still will not fit** (AFK-262): the `<h1>`, down to
a `max-lg:min-w-20` floor and no further. `meta` is the flexible one and the
far-end group holding `actions` is `shrink-0`, so before this the
title was `shrink-0` too and a 320px product page — 32px of back chevron, 24px
of product icon, 86px of run chip and the bell that sat there until AFK-685 —
pushed the bell off the edge with the title still comfortably inside its 60%
cap. Five rems is what the old
comment's "Prot…" was guarding against: the title gives up exactly what the
row needs and stops well before it stops being a title.

AFK-262 set that floor at six rems, against a row carrying one control on its
right. AFK-275 put a second one there — the terminal button — and a 320pt
product header measured 38pt over its own width. All four adjustable things in
the row gave: the header's gap is `gap-2 lg:gap-3`, the far-end group's is
`gap-1.5 lg:gap-3`, and the floor went to five. At 320, 360 and 390 the row's
right edge now lands exactly on its padding.

The back (AFK-984) shrinks too, from a `min-w-13` floor and at most two fifths
of the row. Below `lg` the row gives way in order (AFK-1057): `meta` first,
then the back's label where the back renders, then a `lead`, whole (below),
the title last, as the UX standard's *Navigation and the page header* states. The order holds with or without the back
(AFK-1998): without it, `meta` hides whole before the title gives up a pixel. Flex shrinking is shared out by factor times width, and a
box short by a fraction of a pixel already shows its ellipsis, so the factors
are far apart: `meta`'s box is `shrink-[1000000000000]`, the back
`max-lg:shrink-[1000000]` (`HEADER_CLASS`, the page header's back only), the
`<h1>` keeps its `shrink-[5]`. At ratios of 200 the title still lost a third of
a pixel, and read "Exploratio…", while the back was well above its floor.
`meta` hides whole rather than truncating: its box is one line high
(`h-6 overflow-hidden flex-wrap`) and holds an empty item, then `meta` on one
line, so a box narrower than `meta` wraps it onto the clipped second line. The
box carries `meta`'s gap inside it (`-ml-2`, `pl-2`), so the gap goes with it.
The box is gated on `max-lg` alone (AFK-1998). Until then it was gated on
`group-has-[>[data-back]]/header` as well, so a header without the back kept a
`display: contents` box: `meta` wrapped onto a second line and the title was
the one truncated ("Explorati…"). At `lg` and above the box is
`display: contents` and the row is as it was. A page that hides its own `meta`
below `lg` (`max-lg:hidden`) leaves an empty box whose 8pt of padding the
`-ml-2` cancels, so its header is unchanged.

**The lead gives way after the back's label, and whole** (AFK-9279). A ref cut
to an ellipsis names another thing (AFK-17… for AFK-1751), so a `lead` is shown
whole or not at all. Below `lg`, where a `lead` is passed, it and the `<h1>`
share a box that shows one line (`LeadBox`: `h-12 py-2.5 -my-2.5 px-1 -mx-1
overflow-hidden flex-wrap gap-y-10`, `max-lg:min-w-22`, `shrink-[5]`), laid out
`flex-row-reverse` with `justify-end`. The box is 48px high with 28px of it in
the row, the negative margins taking the rest from the header's padding, so a
44pt link and its focus ring show whole on the line that shows, and the
wrapped line starts 40px below it, out of sight; the box opens
(`has-[:focus-visible]:overflow-visible`) while focus is inside it (AFK-9314).
The lead sits in a span of its own. The `<h1>` comes
after the lead in the DOM but is placed first (`max-lg:order-first`), and
grows from an 80px basis that is also its floor (`max-lg:grow max-lg:basis-20`,
`max-lg:min-w-20`). So the lead sits to the
title's left while the box holds the title at its floor beside it, and
otherwise wraps onto the clipped second line, with the title taking its room.
The screen's order and the reading order stay back, lead, title. The clip only
hides, and a clipped control still takes focus, so while the lead's span sits
on the clipped line (its top at or below the title's foot) `LeadBox` makes it
`inert`, out of the tab order and the accessibility tree: read in a layout
effect before paint, and again by a `ResizeObserver` on the header, the lead
and the title, since the back's label, the gauge and the ref's icon arrive
after the first paint. At `lg`, beside the title, it is never inert. A Do's
session page passes its ref chip as a link to its todo (AFK-9314).
The title's 60% cap is of the header (`max-lg:max-w-[60cqw]`, the header being
an inline-size container, `@container/header`), so it holds the same in the
box as out of it, and from `md` to `lg` the header draws as it did. At 320 the
back and the title at their floors, the terminal and the gauge leave a chip
about 46px, less than any afk ref takes, so a session's ref chip hides there
and shows from 375. Only an Admin at All's header draws the gauge and the terminal (the status
answer carries limit readings to that sight alone, and `TerminalHeaderButton`
draws only for it), so anyone else's row has their 44px each and two of the
far-end group's 6px gaps more. At `lg` the box is `display: contents` and the row is as it
was.

Note also that `truncate` and `max-w-*` were **inert** on the old inline
`<Link>` (neither applies to a non-replaced inline box); now that the link is
`inline-flex` the cap bites, so the label is wrapped in a `min-w-0 truncate`
span that can actually ellipsize.
