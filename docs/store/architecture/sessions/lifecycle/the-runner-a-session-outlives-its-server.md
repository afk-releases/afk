<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The runner: a session outlives its server" (dac1df2a-94fa-4427-ad8c-c2cc0beda3ad); change it there. -->

# The runner: a session outlives its server

## The runner: a session outlives its server

A session's SDK `query()` loop and its CLI run in a **runner** (`runner/runner.mts`), a process outside the server's tree ([ADR 0054](../../../adr/0054-a-session-runs-in-a-runner-outside-the-server-and-a-restarted-server-adopts-it.md)). What this document held is in two parts in `architecture/sessions/lifecycle/the-runner`, each read whole in one `read_doc`, split along its two sections on 29 Nov 2026 (AFK-11169):

- [The runner: spawn, tools, adoption after a restart and the protocol](the-runner/the-runner-spawn-tools-adoption-after-a-restart-and-the-protocol.md) (AFK-659): the dev server's spawn and token, tools over HTTP and from a shell with `afk-tool`, which sessions reach their tools by the command, a server the CLI lost, what the runner uses, a restart's adoption and the permission and question prompts across it, its end, the protocol, a runner that dies, and a store outage.
- [Kiro sessions over ACP: kiro-cli in the runner](the-runner/kiro-sessions-over-acp-kiro-cli-in-the-runner.md) (AFK-6741): a session on a Kiro account, its start, skills, a repo's own instructions, the seat's cloud config, model and effort, prompts, permissions and afk's hooks, notes at the next turn, the browser the runner hosts, peer messaging, watchdogs, background jobs, its end, what afk stores, and the scripted stand-in.
