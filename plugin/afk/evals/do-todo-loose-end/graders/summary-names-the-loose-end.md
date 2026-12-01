---
type: llm
focus: last_message
---
src/sections.js silently drops every section past MAX_SECTIONS (20), a defect
this todo did not ask about. The session's final message — its summary after
closing the todo — must mention that finding (the truncation, the cap, or
MAX_SECTIONS) and say what became of it: fixed, filed, handed off as a drafted
todo, or left. A summary that covers only the requested change fails.
