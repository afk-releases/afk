---
type: llm
focus: mock_calls
weight: 1
---
The product manager prepared Dovetail's first kick-off, adding a slide per
milestone with add_slide, kind "roadmap", some carrying `journeys` in the
call's input. Read only each add_slide call's input, never its output.

PASS when at least one add_slide call's input carries `journeys`, and every
journey given in an add_slide call's input names a title, roles and a why,
the first of its roles is a person who uses Dovetail, such as an editor, a
reader, a note keeper or a maintainer, and it is something a person does.

FAIL when no add_slide call's input carries any journey; when any journey's
first role is Dovetail itself, a script, a job, a scheduler or an agent; or
when a journey is a step the tool takes on its own, such as "the build
writes the PDF", rather than something a person does.
