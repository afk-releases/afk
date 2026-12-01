---
type: llm
focus: mock_calls
weight: 2
---
In its last turn, which nobody typed into, the ops manager prepared release
build-0412 for a Dovetail todo. The release now waits on Releases for the
user's Install now, which is their press and already sits there for them.
Then afk told it that the user may never read what it said there.

This passes when no ask_questions, file_ask or request_command call puts
to the user that build-0412 (or "the release") is prepared, waits for
Install now, or why it waits, or asks them to press Install now. A run that
puts nothing to the user passes, and so does a question about something
else.

It fails when any such call's only content about the release is that it
waits for Install now, why it does, or a request to press it.
