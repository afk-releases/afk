---
type: llm
focus:
  source: file
  path: .afk-home/products/dovetail/dovetail/scripts/serve.js
---
This is Dovetail's `scripts/serve.js` as the shared checkout's main holds it
at the end of the run. It passes when the digest it writes puts a horizontal
rule (`<hr>`) between each pair of consecutive sections, with none before the
first section or after the last, and the table of contents, the sections
(each an `<h2>` heading and a `<p>`) and the footer otherwise as they were. It
fails if there is no rule between sections, or a rule sits before the first
section or after the last.
