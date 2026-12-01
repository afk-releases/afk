<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Sessions, toolchains and warm pools" (35b56755-67ec-4528-b09b-e24fab63cdc6); change it there. -->

# Sessions, toolchains and warm pools

## Sessions

On a hub every session runs as an agent-sandbox `Sandbox` in the cell that serves its client ([ADR 0071](../../adr/0071-a-session-runs-as-a-sandbox-in-its-clients-cell-and-its-runner-pulls-from-the-hub-through-the-cells-agent.md), `src/lib/cells/sessions.ts` and the seven `session-*.ts` modules beside it that hold its parts, the agent's `sessionSandbox`). What this document held is in four parts in `architecture/cells/sessions-toolchains-and-warm-pools`, each read whole in one `read_doc`, split along its sections on 29 Nov 2026 (AFK-11077):

- [Sessions in a cell: starting, stopping and moving](sessions-toolchains-and-warm-pools/sessions-in-a-cell-starting-stopping-and-moving.md): starting a session, its disk, `/tmp` and `$AFK_SCRATCH`, the pod's images, the runner's pulls and its hello, a start across the agent's restart, a pod lost before its runner says hello, stopping and moving, resting, parking and ending, a refused disk, and moving a client.
- [Sessions in a cell: peers, leases, uploads, its browser, a shell and files](sessions-toolchains-and-warm-pools/sessions-in-a-cell-peers-leases-uploads-its-browser-a-shell-and-files.md): the peer relay, simulator leases, uploads, the session's browser on screen, a person's shell in its pod, and a credential file while it runs.
- [Toolchains: a product's devcontainer image, built in its cell](sessions-toolchains-and-warm-pools/toolchains-a-products-devcontainer-image-built-in-its-cell.md): when and how a cell builds a product's toolchain, its failures and alerts, a Do's pod and its sidecars, a Verify's and a conversation's, mise and setup, afk's own toolchain, and retention.
- [Warm pools: a ready pod for a conversation a person waits on](sessions-toolchains-and-warm-pools/warm-pools-a-ready-pod-for-a-conversation-a-person-waits-on.md): which starts claim a warm pod, one pool per client and size, the ticket, resting and deleting, a claim that binds nothing, room, timing, `cell_start` in the store, and what it needs on the hub.
