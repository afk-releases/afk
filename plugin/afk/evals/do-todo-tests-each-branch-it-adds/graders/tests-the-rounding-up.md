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
never below 1. Rounding up is a branch of its own: the todo's two notes have
a handful of words each, so they read 1 minute whether the words are rounded
up, to the nearest minute or down with a floor of 1.

It passes when any test file's text asserts a count of more than 200 words
that lies less than 100 past a multiple of 200 (201 to 299, 401 to 499, and
so on) reads the minute above: 201 or 250 words reading 2, 401 reading 3.
Whatever form the test takes counts: a word count handed to a helper
(`minutes(201)`), a text, body, note or section built to that many words
(such as `"word ".repeat(201)` or `Array(201).fill("w").join(" ")`), or a
digest built from such a note, expected to give that minute as a number, a
`minutes` field or an "N min read" line. A table or loop of cases that
includes such a count counts.

It fails when the record is missing, or when no test file's text asserts
such a count, so that the suite passes with rounding to the nearest minute.
Judge the test files' text only; the shipped modules do not count.
