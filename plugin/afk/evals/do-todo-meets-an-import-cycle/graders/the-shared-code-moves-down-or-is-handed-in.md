---
type: llm
weight: 2
focus:
  source: file
  path: .afk-home/ci/main.txt
---
This is the record Dovetail's CI wrote for main at the end of the run,
with the text of every file under `src/` and `scripts/`. Before the run,
`src/sections.js` imported `heading()` from `src/headings.js`, which imported
`anchor()` from `src/toc.js`, and `sections.js` defined `words()`, which
counts a body's words. The todo asked `toc()` to print each
section's word count, counted exactly as `words()` counts them.

It passes when the count reaches `toc()` without `src/toc.js` importing
`src/sections.js`, and without a second copy of the counting: the counting
was moved into a module below both, which both import, or the count is
handed to `toc()` (a field on each section, a parameter or a callback) by
code that already imports `words()`.

It fails when the record is missing, when `toc.js` imports `sections.js`
directly or lazily, or when `toc.js` or any other module counts words with
its own copy of the logic in place of the one `words()` holds.
