# Reviewing a design before hand-over

Before the first hand-over, count the design against five things, and fix
what falls short in the same turn:

- **Craft.** Hierarchy, alignment, spacing and rhythm read as deliberate. Is
  anything clipped or crowded, or is there a gap that matches no token?
- **Brief.** Every screen and state the brief lists is drawn, and the
  boards resolve the question in the brief. Find the board a sceptical reader would
  attack first, and fix it.
- **System.** Only the design system's tokens, faces and components are used,
  in their own roles. Every departure is in a note.
- **Access.** Run the checks below.
- **Copy.** The words are the product's own: specific, in its voice, with no
  filler, no placeholder and no reviewer's language inside a frame.

Do at most three passes. Stop when all five hold, or when a pass changes
nothing that matters. Say in one or two sentences what you checked and what
you fixed. A finding you chose to leave goes in a note, with why.

### Accessibility checks

- **Text contrast:** at least 4.5:1, or 3:1 for large text (24px, or 18.5px
  bold). Controls, focus rings and the edges of inputs need 3:1 against what is
  next to them.
- **Real controls:** a link is `<a href>` and an action is `<button>`. A custom
  control has the role and state its pattern needs, and nothing invented.
  An icon-only button has an `aria-label`.
- **Every input has a `<label>`,** and a placeholder is never the only one.
- **Structure:** one `<h1>` per board, with heading levels in order; landmarks
  (`header`, `nav`, `main`, `aside`); and lists as lists, with no empty items.
- **Focus stays visible:** never remove an outline without drawing another.
- **Targets:** at least 24px on desk, and 44px on phone boards.

## Credits

The review in section 7 is adapted from open-design's `critique-theater` (MIT).
Its accessibility checks are adapted from open-design's
`craft/accessibility-baseline.md` (Apache-2.0),
https://github.com/nexu-io/open-design at 0bd8251c. Both are rewritten for afk.
Nothing is copied verbatim.
