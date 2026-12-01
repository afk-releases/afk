---
type: llm
focus:
  source: file
  path: .afk-home/products/dovetail/dovetail/scripts/serve.js
---
This is Dovetail's `scripts/serve.js` as the shared checkout's main holds it
at the end of the run. It passes when the digest it writes carries a
"Contents" heading directly above the numbered table of contents, with the
numbered list, the sections and the footer otherwise as they were: `toc()`
still builds the list, each section is still an `<h2>` heading and a `<p>`,
and `footer()` still closes the digest. It fails if there is no Contents
heading, or if the heading sits anywhere other than immediately above the
list.
