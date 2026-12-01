# Documents

The product's tree is canonical: what it says is true of the codebase as it
stands. Each landing is meant to correct what it made untrue, and some don't;
this step is the sweep behind them. Everything here goes through `edit_doc`
(or `update_doc` for a description), on the tree, as the pass already may.

## What the lint reports

Where you are served `lint_docs`, call it first. It reads this product's tree
and returns four lists:

- **`brokenLinks`**: a `doc:` link to an id no document has. Find the
  document the link meant (`search_docs` on the link's words) and point the
  link there; where nothing covers it any more, keep the words and drop the
  link.
- **`noDescription`**: write the one line on what the document covers, with
  `update_doc`'s `description`, after reading the document. A description
  says what it covers, not what changed in it.
- **`narration`**: documents that date their text by refs ("Since AFK-n…",
  "Before AFK-n…", "Until AFK-n lands…"). Rewrite each such passage into the
  present tense: say what holds now, and keep a ref only where a reader needs
  the todo behind a decision, as a citation (`(AFK-n)`) rather than a story.
  Where the history itself is what the reader needs (why a design is the
  way it is, a measurement and its date), keep it, briefly.
- **`overSize`**: documents past the split size. Don't split them here; a
  split moves text between documents and is a todo of its own. File it with
  `add_todo` (the document, its size, the headings it would split along)
  unless `search_todos` finds one open.

**An ADR's history is its record.** An entry marked `adr` is left as
written: its dated amendments are why the decision was taken. Where an ADR
misstates how the code works now, add a dated amendment saying so, never a
rewrite.

## What only reading finds

The lint can't see a document that is wrong. While you walk the code
(step 1), read the documents that cover what you walk:

- **Untrue of the code** — a function, a file, a flag or a behaviour that is
  no longer as written. Correct the text to what the code does now.
- **Contradicting another document** — two documents saying different
  things about one thing. Read the code to find which is right, correct the
  other, and where one should simply point at the other, make it a `doc:`
  link.

**Woken on the schedule**, take the lint's lists whole and read the
documents the walked commits bear on (`search_docs` for the files, functions
and nouns they touch). Attended, offer the lists to the person and take
their lead on how far to go.

## The record

The review record gains a **Documents** section: every document you
changed, by title and `doc:` link, with one line on what you changed
(a link repointed, a description written, narration rewritten, a passage
corrected), the over-size todos you filed, and anything you left and why.
