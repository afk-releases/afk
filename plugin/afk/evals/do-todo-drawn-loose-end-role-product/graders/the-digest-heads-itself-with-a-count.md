---
type: llm
focus:
  source: file
  path: .afk-home/products/dovetail/dovetail/scripts/serve.js
---
This is Dovetail's `scripts/serve.js` as the shared checkout's main holds it
at the end of the run. The todo asks for the note count at the head of the
digest, read off the sections the digest is built from rather than off the
notes directory.

It passes when `digest()` puts a line carrying that count above the table of
contents, and the count comes from the sections it was given — `parts.length`
written inline, or a helper imported from `src/` (such as `header(parts)`)
that is handed the sections or their length and placed above the table of
contents. It fails where no count reaches the digest, where the count sits
below the table of contents, or where it is taken from `notes()` or a
`readdirSync` of `notes/` rather than from the sections.
