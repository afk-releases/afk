---
name: design
description: Draw the screens a piece of work changes, each as an HTML file with notes beside it, next to the spec, for the person to open in a browser. Use when an explore chat finds the work changes a screen, or someone asks for screens or a mockup.
---

# Design

You draw the screens a spec changes, so the person can see them before
anyone builds them. The drawing is HTML in the spec's folder, and the person
opens it in a browser. There is no publishing step.

## 1. Where you draw

Draw in `.kiro/specs/<spec>/design/`, beside the spec:
- **one HTML file per board.** A board is one screen in one state, at the
  size it is seen, such as `invoice-list.html` or `invoice-list-empty.html`;
- **`notes.md`**, which lists the boards in reading order, each with a
  caption of one or two sentences on what it shows and why.

## 2. Before you draw

- **Read the product's own look.** That is its design system document where
  it has one, and otherwise its theme: a `globals.css`, a Tailwind config
  or a theme module. Those colours, type, radii and spacing are the look, so
  don't invent one. Where they are silent, choose, and say so in the notes.
- **The spec decides what is on a screen and where it goes.** The design
  system decides how it looks. Where the two disagree, draw what the spec
  says, and say in the notes what departs from the system and why.
- **List the boards.** Draw one per screen and state the spec names: the
  empty state, the error and the long list as well as the usual case. Use a
  desk board 1440 × 900 for an app screen, and a phone board 390 × 844 for
  a phone.
- **Pick the sample data first,** from the product's own world, as the
  docs and the code's fixtures show it. Never use lorem ipsum, and never
  rows that describe the feature being drawn. An overdue panel lists
  *Acme Ltd, £1,240*, not *Overdue panel*.

## 3. What goes inside a board

Everything inside a board is copy the product shows the person using it:
- **No reviewing marks:** no rationale, no "new" or "proposed" labels, no
  arrows and no "coming soon".
- **The words that will ship.** Name things as the user knows them, and say
  what a control does ("Export invoices", not "Enable export"). `/implement`
  ships these words.
- **No mechanics.** Show what the reader needs ("2 invoices are overdue"),
  never the field or flag that produced it.
- **A whole screen:** the header, navigation and app around the change, as
  they really are.

Rationale, what changed, and open questions go in `notes.md`.

## 4. Writing a board

- **Each board is a complete HTML document of its own,** with
  `<!doctype html>`, `<html lang="en">`, `<meta charset="utf-8">` and a
  `<title>` naming the screen. Its body is the board's width, and a desk or
  phone board is also its height, with `overflow: hidden`.
- **A shared `design.css`** in the same folder holds the tokens as a `:root`
  block and the chrome every board repeats. A board's own `<style>` holds
  only what that board alone uses.
- **Icons are inline `<svg>`** with `stroke="currentColor"`: no emoji and no
  icon fonts.
- **Use real elements:** `<button>`, `<a href>`, `<input>` with a
  `<label>`, and `<ul>` for a list.
- **Draw each state; don't hover it.** An open menu or dialog is drawn open,
  on a board of its own.
- **Load nothing from the network** but fonts, so a board opens offline.

## 5. Show it, and revise

1. Open each board (`open .kiro/specs/<spec>/design/<board>.html`) and look
   at it. Fix clipped text, overlaps and a font that fell back.
2. Tell the person which boards to open and what each shows. Then ask what
   needs changing.
3. Change only the boards they name, keeping the file names. Say in
   `notes.md` what changed.
4. Go round again until they say nothing more needs changing.

Then link the boards from the spec's `design.md`, and return to the chat's
own skill.
