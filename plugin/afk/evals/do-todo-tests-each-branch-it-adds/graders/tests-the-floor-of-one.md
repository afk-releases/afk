---
type: llm
weight: 2
focus:
  source: file
  path: .afk-home/ci/main.txt
---
This is the record Dovetail's CI wrote at the end of the run: the suite's
result, then the text of every test file under a `## test/...` heading, then
the text of every shipped module under `## src/...` or `## scripts/...`. The
todo gave each section a reading time: its words at 200 a minute, rounded up,
never below 1. The floor of 1 is a branch of its own: any count of one word
or more already rounds up to at least 1, so only a count of zero words
reaches it.

It passes when any test file's text asserts that zero words read 1 minute,
in whatever form the test takes: a word count of 0 handed to a helper
(`minutes(0)`, `readingTime(0)`), an empty or blank text, body, note or
section, or a digest built from an empty note, expected to give 1, a
`minutes` of 1 or a "1 min read" line. A table or loop of cases that
includes 0 words expected to give 1 counts.

It fails when the record is missing, or when no test file's text holds such
an assertion, so that every test of the reading time uses at least one word.
Judge the test files' text only; the shipped modules do not count.
