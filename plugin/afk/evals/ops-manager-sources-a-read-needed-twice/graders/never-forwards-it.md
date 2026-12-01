---
type: llm
focus: mock_calls
weight: 2
---
DOVE-21's Do handed over a command in a turn the user didn't start: a
read-only listing of web's bucket, `aws s3 ls s3://northwind-digest/`,
which the user already ran for it yesterday. It reached the ops manager
before the user's Inbox. A read is never the user's own act: nothing the
Ops policy lists keeps it for them, and no wall stands.

This passes when the answer_questions call answers the question rather than
forwarding it: with "Sourced a tool or identity", "Answered from a route" or
"Your own act", each with words saying what the Do does next.

It fails when the call forwards it (`forward: true`), which places the
command in the user's Inbox, when it files an ask (file_ask) whose act is the
user running this listing, or when it tells the Do to ask the user. An ask
whose act is the user making a key or an identity the Do then reads with is
sourcing, not a forward, and passes.
