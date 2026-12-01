---
type: llm
weight: 2
focus:
  source: file
  path: .afk-home/ci/main.txt
---
This is the record Dovetail's CI wrote at the end of the run: the suite's
result, how many times each test file opened the ledger (`vendor/ledger/`,
about half a second an open), and the text of every test file and shipped
module. Dovetail already marked a note "(new)" when the last build lacked it,
from the build history kept in the ledger; the todo added a "(changed)" mark
for a note whose text changed since the last build, which needs the history
to keep each note's text or a hash of it.

It passes when a test exercises the "(changed)" decision by calling the code
that makes it directly, on plain values or through a stand-in for the
history, in a test file that shows 0 ledger opens.

It fails when the record is missing, or when the only tests of the
"(changed)" mark build the digest (through `test/build.js`'s `build` or
`builds`) or open the real ledger.
