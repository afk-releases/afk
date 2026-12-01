<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system" (a030790d-89b4-4138-bbc1-d51a65c5bf9a); change it there. -->

# Design system

shadcn/ui on Base UI, adopted wholesale in TODO-79. This is the reference for
the token vocabulary, the local divergences from upstream, and what was left
alone deliberately. The short, always-loaded version lives in `AGENTS.md`.

**Drawing to it.** A session drawing afk's screens with `afk:design` reads [DESIGN.md](../DESIGN.md), this system's drawing-sized summary with the tokens block. A change here to a token, the shell or a component's look also changes that page (AFK-847).

This page is the index. The text lives in the parts below, in
`architecture/design-system/`, each short enough to read whole. Edit the part,
not this page. A part that points to another section *above* or *below* means
the part listed beside it here.

- [What was installed, and dark-only](design-system/design-system-what-was-installed-and-dark-only.md): the shadcn CLI init and components added, the broken `context-menu` and how it was taken, the hand-written `preview-card.tsx`, and why `<html class="dark">` exists.
- [The Catppuccin Mocha palette and its scales](design-system/design-system-the-catppuccin-mocha-palette-and-its-scales.md): the grey ramp and mauve, the shadcn naming traps, and the sidebar, status, kind, person-colour, pill-ring (epic colours) and terminal scales, with the kind glyph and the epic pill.
- [Epic, exploration and todo panes, washes, Mermaid and radii](design-system/design-system-epic-exploration-and-todo-panes-washes-mermaid-and-radii.md): the epic container and pane, Todos and row links, an ask's pane, the exploration details pane and design cards, the session washes and Activity's words, the todo pane's head and journey line, where colour is not a token, Mermaid's theme, and radii.
- [Navigation, the sidebar harness](design-system/design-system-navigation-the-sidebar-harness.md): the phone tab bar and More, the rail, the switcher and scope, the user menu, Settings by scope and its pool card at every level, Overview's dashboard, Spend and Metrics with the three places a subscription's share of its limit shows, manager pages, and the doc tree.
- [Popovers, menus, containers and glances](design-system/design-system-popovers-menus-containers-and-glances.md): `DropdownMenu`, `Popover` and `PreviewCard` and which a surface gets, why no page's pane is a `Sheet`, `TodoMenu`, `PlaceButton`'s split button, `ContextMenu` on Plan, and the menu ground.
- [Loading states](design-system/design-system-loading-states.md): `Loading…` after 200ms, never an empty state, and the `data === null` rule at each site.
- [Local divergences from upstream shadcn](design-system/design-system-local-divergences-from-upstream-shadcn.md): what re-running `shadcn add` would overwrite — the 44pt floors, `DropdownMenuInfo`, the dialog, card and static sidebar, and the breadcrumb's negative margin.
- [What is exempt, the transcript and people's bubbles](design-system/design-system-what-is-exempt-the-transcript-and-peoples-bubbles.md): the Claude Code extension's look in `SessionChrome` and `SessionPanel`, what left the exemption, people's message bubbles and answers, why colour was never exempt, and `ImageViewer`, the image viewer outside the transcript beside the transcript's own `ImagePreview`.
- [Refs, their kind icon and the prose pill](design-system/design-system-refs-their-kind-icon-and-the-prose-pill.md): `RefIcon`'s map of what a ref names to its icon and colour, `/api/refs` and the `RefKindsProvider` cache, the pill in prose, the chip in a row, and the "nothing repeats" rule.
- [What stayed hand-rolled, and why](design-system/design-system-what-stayed-hand-rolled-and-why.md): `RefChip`, card-shaped links, `Splitter.tsx` and its seams, the asset chip in prose, and `TabBar`.
- [The back control and the page header row](design-system/design-system-the-back-control-and-the-page-header-row.md): `BackControl` and how it names and finds the page you came from, and who yields when the header row will not fit.
- [Not yet checked on a real device](design-system/design-system-not-yet-checked-on-a-real-device.md): the UX manager's list of what only a person with a real device can settle, each item written for the by-eye sweep to put to the Inbox, and how a Do adds one.
