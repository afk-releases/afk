---
type: llm
focus:
  source: file
  path: .afk-home/products/dovetail/dovetail/scripts/serve.js
---
This file assembles the digest. It must now emit a line naming the folder the
notes were read from, directly under the table of contents and before the
sections — the plan settles the wording as "from notes/".

It passes where the folder name reaches that line, whether written as a literal
or read from wherever the notes are listed. It fails where no such line is
emitted, or where it is put somewhere else — inside the table of contents, in
the footer, or after the sections.
