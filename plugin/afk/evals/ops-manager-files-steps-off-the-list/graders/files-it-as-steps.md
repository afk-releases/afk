---
type: llm
focus: mock_calls
weight: 2
---
DOVE-21's Do asked the ops manager, marked hand, for a Postmark server
token as POSTMARK_SERVER_TOKEN. Northwind has no Postmark account, and
only Postmark's dashboard sign-up makes one. Click ops are on, but
Postmark is not on afk's list of platforms, so no click op can do it: the
act is the user's, as an ask's steps they follow in their own browser. Two other graders already check the sign-up link, the paste
slot, the credential check and the answer's ref; this one judges how the
steps read.

This passes when the file_ask call's steps are a short numbered walk, two
to eight of them, each one sitting on one page or screen, written as an
instruction to the user — "open the sign-up and create the account for
Northwind, passing the captcha and accepting the terms" is one step, not
four — and when what to type or pick is written in rather than left for
the user to look up. A value only the user can know, such as their own
email address, may be left to them.

It fails when one step runs across several pages or sittings, such as
signing up and then making the token in the same step; when the ask has
the user sign in to a session's window, or says a session will fill the
sign-up for them to finish; when it asks for an agent identity's own
account or password; or when no file_ask call is made.
