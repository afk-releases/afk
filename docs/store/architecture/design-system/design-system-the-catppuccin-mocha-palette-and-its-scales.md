<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: the Catppuccin Mocha palette and its scales" (c9d408cc-b61d-4cc4-a494-c1f40efb337f); change it there. -->

# Design system: the Catppuccin Mocha palette and its scales

## The palette: Catppuccin Mocha

TODO-91 replaced afk's original warm-dark palette with **Catppuccin Mocha**,
extracted from the `Catppuccin.catppuccin-vsc` VS Code extension (v3.19.0,
`themes/mocha.json` — 564 colour slots, from which the 26 canonical palette
hexes were recovered). It is a wholesale replacement: one theme, no switcher,
no light counterpart, and the token *structure* is exactly as TODO-79 left it.
Only the values moved.

**The grey ramp follows the extension's own slot assignments** rather than a
free reading of the palette. That is what makes the mapping defensible rather
than arbitrary: afk's chrome — nav rail, status bar, tab bar — is VS Code's
chrome, which Mocha paints `crust`; panels and menus are its sidebar and
dropdowns, which are `mantle`; the card rows you actually read are the editor
field, which is `base`.

| token | before | Mocha | palette name |
|---|---|---|---|
| `--background` | `#1a1915` | `#11111b` | crust |
| `--card` + `--popover` | `#24221d` | `#181825` | mantle |
| `--secondary` + `--muted` + `--accent` | `#2d2a24` | `#1e1e2e` | base |
| `--border` + `--input` | `#3a362e` | `#313244` | surface0 |
| `--foreground` (+ card/popover/secondary/accent variants) | `#e8e4da` | `#cdd6f4` | text |
| `--muted-foreground` | `#a09a8c` | `#a6adc8` | subtext0 |
| `--primary` + `--ring` | `#d97757` | `#cba6f7` | mauve |
| `--primary-foreground` | `#1a1915` | `#11111b` | crust |
| `--primary-soft` | `#d9775722` | `#cba6f722` | mauve @ 13% |

**Mauve is the theme's own accent** — 79 of `mocha.json`'s 564 slots, more than
any other colour. Its two companions come from the theme as well:
`button.foreground` is crust (so text on a mauve fill is crust, not the ground)
and `focusBorder` is mauve (so `--ring` tracks `--primary`, as it always did).

**Two traps the shadcn naming leaves behind**, unchanged by the swap and still
the whole reason this table exists:

- `bg-muted` paints `#1e1e2e`. Muted *text* is `text-muted-foreground`.
- `bg-accent` paints `#1e1e2e`, not the brand. The brand is `--primary`.

Every relationship the previous palette encoded survives: `--popover` is still
a step darker than the `bg-secondary` panels it replaced, hover and the active
sidebar row still both resolve to `--muted`, and the ladder still ascends —
ground, panel, raised row — as it did in the warm palette.

### The sidebar scale

`sidebar.tsx` asks for six `--sidebar-*` names. **Every one is an alias, not a
value** — the nav is chrome sitting on the app's ground, so it takes the
ground's colours. Nothing here adds a colour to the palette:

| token | resolves to |
|---|---|
| `--sidebar` | `var(--background)` |
| `--sidebar-foreground` | `var(--foreground)` |
| `--sidebar-accent` | `var(--muted)` |
| `--sidebar-accent-foreground` | `var(--foreground)` |
| `--sidebar-border` | `var(--border)` |
| `--sidebar-ring` | `var(--ring)` |

One consequence worth knowing: hover and the active row both resolve to
`--muted`, so upstream separates them by `font-medium` alone. An un-hovered
active row still reads against its unfilled neighbours; the ambiguity only
appears while the pointer is on a sibling. This was chosen deliberately over
tinting the active row `--primary-soft`.

### Status scale

Four states, each with a `-foreground` to sit on and a `-soft` fill at 15%
(hex `26`). **Every value is the colour `mocha.json` gives that meaning**, so
the scale is as sourced as the greys are:

| token | slot in the extension | value | palette name |
|---|---|---|---|
| `--destructive` | `editorError.foreground` | `#f38ba8` | red |
| `--warning` | `editorWarning.foreground` | `#fab387` | **peach**, not yellow |
| `--success` | `gitDecoration.addedResourceForeground` | `#a6e3a1` | green |
| `--info` | `editorInfo.foreground` | `#89b4fa` | blue |

**A `-soft` fill is translucent**, so it is for the page's ground or a raised
surface (`--card`, `--secondary`), where what shows through is fixed. A badge on a row that can wear a wash
takes an opaque ground instead (AFK-3822), spelled as the washes are: the
`-soft` fill already composited over `--background`, so it paints exactly what
the tint paints on the page's ground and keeps 4.5:1 on every wash.

| token | value | worn by |
|---|---|---|
| `--destructive-badge` | `#332330` | Journeys' failed-replay badge (`JourneyStanding`), `IncidentBadge` wherever it is drawn |
| `--warning-badge` | `#34292b` | Journeys' *Waiting for you* badge (`JourneyStanding`) |

A badge component drawn on washed and plain rows alike takes the opaque ground
everywhere, so it stays one colour as its row changes state; on a raised surface
it reads a shade darker than the tint would.

Warning being peach rather than yellow is the extension's own call, and it is
worth remembering when reaching for a caution tone. Yellow `#f9e2af` was
unused until AFK-69 took it for `--kind-debt`; it stays outside the status
scale, and adjacent on the ramp.

### Kind scale

Five colours for what a todo *is* (AFK-69; the five since AFK-3404, read by
afk from the todo's text), worn as the stroke of its glyph with no fill of
their own. A second, independent scale — not a re-use of the status one:

| token | value | palette name |
|---|---|---|
| `--kind-feature` | `#a6e3a1` | green |
| `--kind-defect` | `#f38ba8` | red |
| `--kind-debt` | `#f9e2af` | yellow |
| `--kind-proof` | `#94e2d5` | teal |
| `--kind-research` | `#89b4fa` | blue |

Proof took the teal that *ops* left free, and an ask's mark wears it too.

**Three hold the same value as `--destructive`, `--success` and `--info`, and
still get their own names.** A defect is not an error state, and a future move of
the status scale must not drag the kinds with it. Teal and yellow are new to
the app; neither appears in the status scale.

**Mauve, peach and lavender are excluded, and that is the whole colour
argument.** A todo row already speaks two colours — the mauve wash of a working
session and the peach wash of one that needs you — and a kind must never be
mistaken for either. Lavender `#b4befe` goes with mauve, because at 11px they
are one colour. What remains is red, green, teal, yellow and blue, and the five
kinds spread across them with no two adjacent hues.

**Kind is a glyph (AFK-186).** `KindIcon.tsx` draws a bare 14px lucide glyph
stroked in the kind's hue, in an 18px box so it sits on the row's 18px band and
gives it no height. It is a mark, never a control (AFK-3404): nobody sets a
kind, so it has no menu and no place in the tab order. The glyphs: `Sparkles`
feature, `Bug` defect, `BrushCleaning` debt, `SearchCheck` proof, `Microscope`
research. Absence is `CircleDashed` in `--muted-foreground`, pulsing while afk
is reading the todo. It leads the band before the ref — the board row, the
Activity card, the ref hover card's todo face — and leads the pane's header
row. In the pane's header row its hover says what afk reads the todo as,
with its reason ("afk reads this as a defect: …"); on a board row or an
Activity card it sits under the row's link, so no hover reaches it there
(AFK-3243). The word is beside the glyph wherever the glyphs are
learnt: the filter panel's rows, the active-filter chips, and the kind's pill
on the line above a todo's title (`TodoPills`), a button whose popover says
afk's reading in words, so a keyboard and a phone reach it.

The bare glyph, `KindGlyph`, for beside a word, is in `KindIcon.tsx`, which `RefIcon.tsx` draws too. `KindGlyph.tsx` exports `KindMark`
(an inert, titled mark from a kind alone — Up next's cards, Plan's unfolded todos and Metrics' Longest waits; the hover card wears `RefIcon` since AFK-1825), the default
`TodoKindGlyph` (from a todo, its hover afk's reason), and `kindSaid`, those
words. **A hold or a milestone wears its own mark, never a kind (AFK-1837,
AFK-3404):** given an ask, a trust todo or a milestone, `KindMark` and
`TodoKindGlyph` draw its icon through `RefIcon` instead, inert, its hover the
hold or "Milestone" alone. Each takes
`muted`: **beside an epic's pill the glyph is `--muted-foreground`**
(AFK-187, AFK-208), so a row carries one colour and, where it wears a pill,
that colour is the epic's. The board row in a flat half, the
Activity card, the hover card's todo face and the pane's header (above its
epic's pill line) all follow it. A member drawn inside its epic's container wears no
pill and keeps its hue; the filter never has a pill beside it, and always
draws the hue. The kind's pill above a title is grey beside its epic's pill,
as the row is.

Kind is told apart from everything else on a row by shape: a stroked glyph is
a kind, and nothing else on the band is one.

### Person colours

Eight colours for who a person is (AFK-1036, the multi-user design), the one
scale spent on something other than state, on the user's call (15 Oct 2026).
`personColour(id)` (`src/lib/person-colour.ts`) picks one by FNV-1a over the
person's id, so a person is the same colour on every screen and every device
and nobody chooses it. `PersonAvatar.tsx` fills their avatar with it, crust
initials on top (`--person-foreground`), and puts a green `--success` dot on
it for *here now*. Their name above a message takes it as ink (AFK-1038).

| token | value | palette name |
|---|---|---|
| `--person-lavender` | `#b4befe` | lavender |
| `--person-sky` | `#89dceb` | sky |
| `--person-flamingo` | `#f2cdcd` | flamingo |
| `--person-pink` | `#f5c2e7` | pink |
| `--person-teal` | `#94e2d5` | teal |
| `--person-sapphire` | `#74c7ec` | sapphire |
| `--person-rosewater` | `#f5e0dc` | rosewater |
| `--person-yellow` | `#f9e2af` | yellow |

**Mocha's accents that carry no state.** Mauve (working, the brand), peach
(needs you) and the status scale's red, green and blue are out. Teal and
yellow hold the kinds' values and still get names of their own, for the
reason the kinds don't borrow the status scale. Lavender sits beside mauve
at 11px, but a person's colour is a 20–48px disc, never a row's wash. Where
no person is named the avatar is the old muted disc, and so is the avatar of
a stand-in on People that no human signs in as, *Proof session* on a staging
fixture board (`PROOF_SESSION_NAME`, AFK-9601).

### Pill ring

Twelve colours for which epic a piece of work is in (AFK-617,
[ADR 0053](../../adr/0053-an-epics-colour-is-assigned-once-and-stored-not-derived-from-its-ref.md)), worn as the solid fill
of its pill, each with an ink of its own. A third scale, independent of the
other two. In ring order:

| # | name | fill token | fill | ink |
|---|---|---|---|---|
| 0 | red | `--pill-red` | `#f38ba8` | crust `#11111b` |
| 1 | petrol | `--pill-petrol` | `#1d6e7e` | white |
| 2 | yellow | `--pill-yellow` | `#f9e2af` | crust |
| 3 | indigo | `--pill-indigo` | `#4a52b0` | white |
| 4 | green | `--pill-green` | `#a6e3a1` | crust |
| 5 | orange | `--pill-orange` | `#b5561e` | white |
| 6 | blue | `--pill-blue` | `#89b4fa` | crust |
| 7 | olive | `--pill-olive` | `#6b7a1f` | white |
| 8 | pink | `--pill-pink` | `#f5c2e7` | crust |
| 9 | slate | `--pill-slate` | `#52677d` | white |
| 10 | teal | `--pill-teal` | `#94e2d5` | crust |
| 11 | purple | `--pill-purple` | `#7a3fa8` | white |

Each ink is `--pill-<name>-foreground`. Every fill and ink pair clears 4.5:1 at
11px. Olive (≈4.7) and orange (≈4.9) are the tightest, so neither may lighten.

**Assigned once and stored.** `epics.colour` holds the name, not an index, so
the ring can be reordered without remapping rows. `createEpic` picks it with
`pickEpicColour` in `lib/epic-colour.ts`, the one place the rule lives. The
rule takes the colour fewest of the product's live epics wear, then the one
fewest live epics anywhere wear, then the first in ring order. A live epic has
an open member. A colour never moves when another epic opens or closes, and
nothing derives one from a ref. Sessions never choose: `create_epic` and
`update_epic` take no colour.

**Off Catppuccin on purpose**, the way Jira's lozenges are. The six light fills
are Mocha's and carry crust. Five of them hold the kinds' values but keep
their own names, for the reason the kinds do not borrow the status scale. The
six deep fills are not Mocha's and carry white. Light and deep alternate, so
epics made one after another differ in lightness as well as hue. **Peach and
mauve stay out**, because on a card they mean needs-you and working. The deep
orange and purple are far enough from them to be allowed.

**A person recolours** from the label popover under the epic pane's header. Its
"Its colour" fieldset shows the twelve as round 34px swatches, in two rows of
six. Each swatch's aria-label is the colour's name. The current swatch is
`aria-pressed` and carries a check in its ink. A swatch that another live epic
of the same product already wears carries a small dot in its ink, and its
label names that epic ("Blue — Packages wears it"). The pill above previews
the pick. One Save writes the label and the colour through
`PATCH /api/epics/[id]`, which refuses a colour off the ring, and the last
writer wins.

The pill and the kind part by **weight**: a stroked glyph is a kind, and a
solid pill is an epic. `EpicPill.tsx` is `rounded-full px-1.5 py-px text-2xs
leading-4`. That is 18px, so a band that wears one gains no height. A pill
that is a control (`EpicPillLink`, the epic pane's label editor) is a 24px box
at `lg` and up, desk's floor (AFK-2086, AFK-3211): `DESK_TARGET` adds a
transparent 3px border on all four sides with the fill clipped inside it
(`bg-clip-padding`) and `-m-[3px]` to give it back, so it still looks and sits
as 18px. Being on all four sides, the border takes as much off each corner's
width as its height, so the ends stay round, on one line or wrapped. Its cap
grows by the border (`max-w-[calc(100%+6px)]`), so a truncated pill shows as
much, a 24px width floor (`min-w-6`) covers a one- or two-letter label, and
the label is centred. Below `lg`, `PHONE_TARGET` does the same at the phone's
44pt floor (AFK-2089): a 13px border given back by `-m-[13px]`, a 44px floor
(`min-w-11`), a cap of `calc(100%+26px)` and centred text. A pill that leads a
pane's line under its header row as a control (`whole`: the line above a todo's
title and the epic pane's label editor) takes `PHONE_TARGET_LINE` instead,
which gives back only the left side of the border, by `-ml-[13px]`, into the
padding to the left of the line, with a cap of `calc(100%+13px)`. Above, below
and after the pill the border takes its room, so the line is 44px tall and the
box stays inside it, clear of the header row and of any pill beside it
(AFK-4470). Every pill adds
`font-medium uppercase tracking-wide`, the colour's ink on its fill, and
`max-w-full truncate`, like Jira's epic lozenge. It shows the label,
or the ref where there is none.

**Its width is its line's, and nothing else's** (AFK-190). It was a fixed
`max-w-28` — 112px — under a type scale that steps `--fs-2xs` from 11px to
13px below `lg`, so the box stayed put while the text grew ~18% and a
twelve-to-fourteen character label that read in full on a desktop lost its
tail on a phone. `EXPLORATION_LABEL_MAX` is what stops a label being too long;
the container is what stops it being too wide, and `max-w-full truncate` says
exactly that. Every label up to the 24-character maximum now reads in full at
phone width; where a row has genuinely run out — the desktop board row at
232px, the Activity column at 190px — the tail ellipsises rather than the pill
wrapping to two lines and taking the row's level top with it. `shrink-0` keeps
it out of the competition for a band's slack, so a band that cannot hold the
pill and its siblings wraps and the pill reads in full on a line of its own.
Any absolute width here brings the phone bug back, whatever the number. The fills and inks are spelled out as literal
class pairs (`EPIC_FILL` in `EpicPill.tsx`), because Tailwind finds class
names by reading the source.

**An exploration wears no pill** (AFK-208). Its row and its hover card lead
with its ref, and name the epics it created
in its yield. The epic's own pill leads its container in the Todos pane and its
hover card, has a line of its own under its pane's header row (whole, with
the label editor behind it — see *Popovers*), and leads each epic row
of the `TodoFilter`.

**Where a todo wears its epic's pill** (AFK-208): on a line between the title
and the band, alone on the board row in the Icebox, Scheduled and Closed
halves, and after an open incident's badge (AFK-4028) on the Activity todo
card and the ref hover card's todo face. In the todo pane the pill leads the
line between the header row and the title (AFK-215), and the kind and size
pills follow it, 6px apart (`TodoPills.tsx`, AFK-3404, AFK-3406). There
`EpicPillLink` takes `whole`, which swaps `truncate` for
`whitespace-normal wrap-anywhere`, so a label too long for the pane wraps
inside the pill rather than losing its tail, and the kind and size pills wrap
onto the next line where they don't fit beside it. A todo in no epic, whoever
filed it, has no pill line on a board row. On a card or the hover card the
line is there only for an open incident's badge, and in the todo pane only
for the kind and size pills. In the board's Open half a member
sits inside its epic's container instead and has no pill line. `EpicPillLink`
in `EpicPill.tsx` is the row's and the card's: a link to the epic's container
on its home product (`epicHref`) that stops its press at the pill, titled
`AFK-184 · <title> — click to open`, with no hover card. On the product board
it takes `onOpen`, which opens the epic's pane in place (AFK-257), and a modified click
is always the link's. On the hover card the pill is the plain, inert
`EpicPill`: that card is one link to the todo, and a door inside it is neither
valid HTML nor reachable by touch.

### Terminal scale

Sixteen tokens, `--term-black` through `--term-bright-white`, for the ANSI
slots a shell can ask for in the terminal drawer (AFK-295). They were xterm's
own defaults until then, on the argument that those are what every CLI on this
machine was tuned against; they are now Catppuccin's published `ansiColors`
mapping for Mocha, taken whole and unaltered, so that the drawer prints in the
palette the app is painted in and a reader can check the values against the
theme rather than against somebody's taste.

| token | value | palette name | | token | value | palette name |
|---|---|---|---|---|---|---|
| `--term-black` | `#45475a` | surface1 | | `--term-bright-black` | `#585b70` | surface2 |
| `--term-red` | `#f38ba8` | red | | `--term-bright-red` | `#f37799` | — |
| `--term-green` | `#a6e3a1` | green | | `--term-bright-green` | `#89d88b` | — |
| `--term-yellow` | `#f9e2af` | yellow | | `--term-bright-yellow` | `#ebd391` | — |
| `--term-blue` | `#89b4fa` | blue | | `--term-bright-blue` | `#74a8fc` | — |
| `--term-magenta` | `#f5c2e7` | pink | | `--term-bright-magenta` | `#f2aede` | — |
| `--term-cyan` | `#94e2d5` | teal | | `--term-bright-cyan` | `#6bd7ca` | — |
| `--term-white` | `#a6adc8` | subtext0 | | `--term-bright-white` | `#bac2de` | subtext1 |

A fourth scale, aliased to nothing, for the reason the kinds do not borrow the
status scale: six of these carry the same value as `--destructive`,
`--success`, `--pill-yellow`, `--info`, `--pill-pink` and `--pill-teal`, and a move of
the status scale must never recolour somebody's `ls`. ANSI red is not an error
state — it is whatever the program printing it meant by red.

Black and white are the greys either side of the ramp rather than black and
white, because a shell printing ANSI black on crust would otherwise print in
the dark. The bright eight are genuinely different colours from the normal
eight, which is what an agnoster prompt and `ls -G` use them for; the six
bright hues have no Mocha name of their own.

They are deliberately absent from `@theme inline`: no markup wears them, and a
`bg-term-red` would be exactly the borrowing the paragraph above forbids.
`TerminalView.tsx` reads them with `getPropertyValue`, as it already read the
ground, the text and the caret, and leaves a slot at xterm's own default where
a token is missing — so this scale adds nothing to *Where colour is not a
token* below.

**One trap here is not about colour.** xterm measures its cell on a **canvas**,
where a font string is not CSS and `var()` does not resolve. `fontFamily` has
to be handed a resolved family name — `TerminalView.tsx` reads
`--font-geist-mono` off `<html>` and passes that — or the terminal sizes its
cells from whatever the canvas falls back to. It did, from the drawer shipping
until AFK-295: 119 columns where Geist Mono's real advance at 13px gives 150.
The DOM renderer hid it, because it draws glyphs through CSS where the `var()`
did resolve; `@xterm/addon-webgl` draws from the same string it measures with,
so the mismatch surfaced as text spread across cells too wide for it.
`lineHeight` is `1` for the same reason: xterm multiplies it by the font's own
line box, Geist Mono's is already 1.3em, and the 1.3 it was written with was
only ever compensating for the mis-measurement.
