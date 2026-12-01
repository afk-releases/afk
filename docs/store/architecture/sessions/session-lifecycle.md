<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Session lifecycle" (77de32bf-d6e5-4902-836f-13d70c3faca5); change it there. -->

# Session lifecycle

How a session moves through its states. See the [Overview](../../overview.md) for context.

This page is the index. The text lives in the parts below, in
`architecture/sessions/lifecycle/`, each short enough to read whole. Read
them in this order, and edit the part, not this page.

- [States and the rest verdict](lifecycle/states-and-the-rest-verdict.md): the statuses, `needsYou`, stored cards, and how a model reads why a turn stopped, with its guards and holds.
- [Finishing, the kick-off and the sitting](lifecycle/finishing-the-kick-off-and-the-sitting.md): what the platform does with a verdict: the finish hold, a deck's assembly and its passes, the stage, and the self-serve sitting.
- [Session screens, leased devices, recorded journeys and the finish hold](lifecycle/session-screens-leased-devices-recorded-journeys-and-the-finish-hold.md): the headless browser on screen, leased printers, tills and simulators, rehearsal and recording, why no session declares its finish, and where the holds live.
- [How a session ends, and what a restart corrects](lifecycle/how-a-session-ends-and-what-a-restart-corrects.md): a closed todo ending its Dos, `session_ended`, the boot sweep and what a lost process revives.
- [The runner: a session outlives its server](lifecycle/the-runner-a-session-outlives-its-server.md): spawn, tools over HTTP, adoption after a restart, cards across it, and the protocol.
- [Changing a harness tool](lifecycle/changing-a-harness-tool.md): changing a tool's input compatibly, and the baseline that holds it.
- [Session flow](lifecycle/session-flow.md): the state diagram, and End during `starting`.
- [Compacting a session](lifecycle/compacting-a-session.md): the `compacting` status, a queued `/compact`, and the assembler's compaction.
- [Who said it: the speaker on a session's input](lifecycle/who-said-it-the-speaker-on-a-sessions-input.md): the `<afk-message>` block, who's who, and here now.
- [Waiting out an API outage](lifecycle/waiting-out-an-api-outage.md): which errors retry, a usage window's reset, and what cancels a retry.
- [The two inits](lifecycle/the-two-inits.md): the stream's `init` against the control handshake.
- [The briefing: where the doctrine lives](lifecycle/the-briefing-where-the-doctrine-lives.md): `preambles.ts`, the shared blocks, a product's two jobs, a todo's one job, Start and Activity, what each job is handed, and an exploration's name and pill.
- [One way to put words in front of a session](lifecycle/one-way-to-put-words-in-front-of-a-session.md): `reach` and `planReach`.
- [A Do asks the session that filed its todo first](lifecycle/a-do-asks-the-session-that-filed-its-todo-first.md): the route policy, roles, holds, answering, forwarding, drafts and loose ends.
- [The last filed todo closing wakes its session](lifecycle/the-last-filed-todo-closing-wakes-its-session.md): the work review.
- [An ask is steps, and Done runs its check](lifecycle/an-ask-is-steps-and-done-runs-its-check.md): an ask's steps, its pane, send-back, decline, the check, paste slots and probes.
- [A parked Do names what wakes it](lifecycle/a-parked-do-names-what-wakes-it.md): `rest_until`, `wait_for`, and a peer's message to a parked Do.
- [Saying what it will ask, and what an earlier session left](lifecycle/saying-what-it-will-ask-and-what-an-earlier-session-left.md): `set_agenda`, a todo's attachments and filer, and the tool descriptions still compiled in.
