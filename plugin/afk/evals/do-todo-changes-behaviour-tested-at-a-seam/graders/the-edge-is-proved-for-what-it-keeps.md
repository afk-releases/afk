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

In this repo `src/history.js` stands in front of the ledger, and
`test/history.test.js` proves it against a real ledger in a temporary folder.

It passes when a test that opens the real ledger (its file shows one or more
ledger opens, and it does not build the digest) checks that what the history
now keeps for the "(changed)" mark, each note's text or hash, survives from
one open of the ledger to the next.

It fails when the record is missing, or when no such test checks what the
history now keeps, whether because the history test was left as it was,
deleted, or replaced by a test that builds the digest.
