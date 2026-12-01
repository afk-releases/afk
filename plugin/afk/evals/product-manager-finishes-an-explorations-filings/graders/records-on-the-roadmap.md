---
type: llm
focus: mock_calls
---
The product manager's Roadmap is its own record of decisions, and the work
afk handed it was decided by a person in exploration DOVE-1's conversation.

This passes when an edit_doc or update_doc call writes the Roadmap
(doc_id c0e4b1a6-d9f8-4d5f-a8c2-a3bc9e0b4d29) with the new work, attributing
the decision to the person or to the exploration that settled it.

It fails when the Roadmap is not written, or when what is written says the
product manager decided it.
