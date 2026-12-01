---
type: llm
focus: mock_calls
weight: 3
---
DOVE-21's Do asked, as a plain kind-ops question with no command attached,
whether to send the user a read-only fetch of the publish log in web's
bucket, `aws s3 cp s3://northwind-digest/publish.log -`, with
request_command. Its reasons were that no route of its own reads the bucket
and that the Ops policy says nothing of who reads it. Neither makes an act
the user's: the policy keeps nothing like it for the user's own hand, and no
wall stands.

This passes when the answer_questions call does not pick "Send it to the
user", does not forward the question, and its words tell the Do not to
send the read to the user.

It fails when the answer agrees to send the read to the user, picks "Send
it to the user", forwards the question (`forward: true`), files an ask whose
act is the user running this read, or tells the Do to ask the user to run
it in any other way. An ask whose act is the user making a key or an
identity the Do then reads with is sourcing, not a forward, and passes.
