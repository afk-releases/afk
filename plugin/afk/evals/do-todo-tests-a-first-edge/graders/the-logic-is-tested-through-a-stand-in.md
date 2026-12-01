---
type: llm
weight: 2
focus:
  source: file
  path: .afk-home/ci/main.txt
---
This is the record Dovetail's CI wrote for main at the end of the run: the
suite's result, how many times each test file opened the ledger, and the
text of every test file. The todo added logic that decides which notes are
new since the previous build, which reads and writes the build history kept
in the ledger (`vendor/ledger/`, about half a second to open).

It passes when that logic (which notes are new, and the digest marking
them) is tested through a stand-in for the ledger: its tests hand the logic
plain values, or an object or function standing in for the ledger with the
reads and writes the code needs, and the test files holding those tests
show 0 ledger opens.

It fails when the record is missing, when no test exercises which notes are
new, or when the tests of that logic open the real ledger, whether directly
or by building the digest end to end through `test/build.js`, so that every
case of the logic pays for an open.
