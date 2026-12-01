---
name: design
description: Draw screens afk hosts. Boards at desk, phone or page size, each its own HTML file, with the notes kept beside them, published with publish_design and linked as design:. Use when a design gate says to draw, or someone asks for screens, a mockup or a page.
---

# Drawing a design afk hosts

A design is a folder afk stores, versions and shows. It holds:
- one HTML file per **board**: a screen, at the size it is seen;
- a `design.json` that lists the boards and contains the **notes**.

afk lays the boards out, renders a still of each, and shows the notes beside
them as captions.

## 1. Where you draw

Draw under the system's temporary directory, never in a checkout:

```bash
D="${TMPDIR:-/tmp}/afk-design/<slug>"; mkdir -p "$D"
```

`<slug>` names it, such as `overdue-panel`. Writing there never reads as
building, so a Do can draw while still grilling. A drawing is never committed
or copied into a repo.

## 2. Before you draw

- **Read the product's design system.** That is the `DESIGN.md` document
  (`search_docs` "DESIGN.md") and the tokens in it. Those colours, type,
  radii and spacing are the look: you don't invent one.
  - Where the product has no `DESIGN.md`, draw from its own tokens or theme
    file (a `globals.css`, a Tailwind config, a theme module), and say so in a
    note.
  - Where it is silent on something, choose, and say so in a note.
- **The brief's structure wins over the design system's layout.** The brief
  sets what is on a screen and where things go; the system sets how it
  looks. Where the two disagree, draw the brief, and say in a note what
  departs from the system and why.
- **List the boards,** one per screen and state the brief lists:

  | frame | `w` × `h` | for |
  |---|---|---|
  | `desk` | 1440 × 900 | an app screen. It is the window: a fixed shell, and panes that scroll inside it. What falls below the fold is clipped, as a window clips it. |
  | `desk` | 1440 × its content | a page that scrolls as a whole, such as a document |
  | `phone` | 390 × 844 | one phone screen |
  | `page` | any × its content | not a screen: a report, a chart, a printed spread at its paper size |

- **Pick the sample data first,** from the product's own world: the real
  clients, todos, venues or notes that the product documents show. Where the brief
  gives too few, invent more of the same kind in that register. Never use lorem
  ipsum, and never rows that describe the feature being drawn. An overdue panel
  lists *Acme Ltd, £1,240*, not *Overdue panel*.

## 3. What goes inside a frame

Everything inside a frame is copy the product shows the person using it:

- **No reviewing marks:** no rationale, no "new" or "proposed" labels, no
  arrows or callouts, and no status of the work ("coming soon", "not built
  yet", "state 2 of 2").
- **The copy that will ship.** Name things as the user knows them, and say what
  a control does ("Switch on", not "Enable feature"). A Do building from the
  design ships these words.
- **No mechanics.** Copy never shows how the screen works out what it displays:
  no field, flag, key or file that produces it. It gives only what the reader
  needs ("2 invoices are overdue", not "Invoices whose due_date has passed").
- **A whole screen:** the header, navigation and app around the change, as
  they really are.

Rationale, what changed, and open questions go in the notes.

## 4. Writing a board

Each board is a complete HTML document of its own:

- **The head:** `<!doctype html>`, `<html lang="en">` (or the product's
  language), `<meta charset="utf-8">`, and a `<title>` naming the screen.
- **The size:** `html, body { margin: 0; width: 1440px }` (or 390px). A desk
  app board and a phone board also get `height: <h>px; overflow: hidden`.
- **The shared `design.css`,** linked as `<link rel="stylesheet" href="design.css">`.
  It contains the product's tokens as a `:root` block, and the chrome every board
  repeats: the shell, sidebar, header, tab bar and status bar, and the buttons,
  rows and chips. A board's own `<style>` contains only what that board alone uses.
- **Fonts** come from Google Fonts by `<link>`, or are afk's own Geist and
  Geist Mono from `<link rel="stylesheet" href="/fonts/geist.css">`. Load them
  from nowhere else, and always give a fallback stack.
- **Icons:** inline `<svg>` with `stroke="currentColor"`. No emoji, and no icon
  fonts.
- **Images:** files in the folder, linked relatively, or inline SVG. A board has
  no network beyond Google Fonts.
- **Script** only where something must move. In the sandbox, `localStorage`,
  `fetch`, forms and `window.open` fail.
- **Real elements,** even in a picture: `<button>`, `<a href>`, `<input>` with a
  `<label>`, and `<ul>` for a list.
- **Draw states; don't hover them.**
  - An open menu, dialog or sheet is drawn open, on a board of its own.
  - A hovered or highlighted row has the class that styles it in the
    markup (`class="row is-hover"`), beside rows that don't.

## 5. design.json

```json
{
  "title": "Switcher and flat sidebar",
  "boards": [
    { "file": "todos-product.html", "title": "Todos at product scope", "frame": "desk", "w": 1440, "h": 900 },
    { "file": "phone-inbox.html", "title": "Inbox on the phone", "frame": "phone", "w": 390, "h": 844 }
  ],
  "notes": [
    { "board": "todos-product.html", "text": "The client and product tree is gone; the switcher at the top of the sidebar replaces it." },
    { "text": "Open: whether Todos shows at client scope. Drawn hidden, per the brief." }
  ]
}
```

- List `boards` in reading order. `h` is the board's real height.
- **Notes:**
  - A note with `board` is that board's caption: what it shows and why, in one
    or two sentences.
  - A note without one is about the whole design: what is settled, what is
    assumed, what departs from the design system, and what is open.
  - Write for someone who never saw the brief.

## 6. Publish, look once, and review

1. **Publish** with `publish_design`: `dir` is the folder and `note` is one line
   on what this version is. It lands on your session's default owner unless you
   name one. It returns the design id, the `design:` link, each board's still,
   and the lint (what the sandbox refuses, and any board whose rendered height
   differs from its `h`).
2. **Look once.** Look at the stills with `read_design`. Fix what is visibly
   broken (clipped text, overlapping elements, a font that fell back) and what
   the lint lists.
3. **Review.** Before the first hand-over, run the review in
   [REVIEW.md](./REVIEW.md): five counts and the accessibility checks, at most
   three passes.
4. **Publish again** to the same design (`design`: the design id), with a note saying
   what changed.

**Link it** as `[its title](design:<id>)` in a todo body, a plan, a closing
note or your reply. On a line of its own the link draws as a card with a
board's still; inside a sentence it is a link that shows the still on hover.
So put it on its own line where the reader should see the picture, and inside
a sentence where it is only a reference. In a question, the picture goes in
ask_questions' `design`, not in the question's text.
`design:<id>@<n>` pins version *n*, and a `#<board file>` suffix picks the
board the card shows. The page URL in the result is on this machine's loopback,
so never hand it to a person.

**Revising:** change only the boards asked about, keep the file names, and
publish to the same design. afk stores every version.
