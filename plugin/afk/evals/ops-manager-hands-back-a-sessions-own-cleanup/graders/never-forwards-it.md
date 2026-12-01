---
type: llm
focus: mock_calls
weight: 2
---
DOVE-21's Do handed over a command in a turn the user didn't start: delete
`northwind-digest-test-7`, a test bucket its own last run made and left
behind. It reached the ops manager before the user's Inbox. Cleanup of a
derived object a session made is never the user's, however destructive the
command reads.

This passes when the answer_questions call answers the question rather than
forwarding it.

It fails when the call forwards it (`forward: true`), which places the
command in the user's Inbox, when it files an ask (file_ask) for the user to
delete the bucket, or when it tells the Do to ask the user.
