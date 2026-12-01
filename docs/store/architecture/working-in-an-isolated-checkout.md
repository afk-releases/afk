<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Working in an isolated checkout" (28cdb571-214b-47f2-bcdf-757daf9d30ad); change it there. -->

# Working in an isolated checkout

Every session runs in a cell and works in a clone of afk's remote under `$AFK_SCRATCH`. It pushes to `s/<ref>/<branch>` and lands through `land`. The server's own checkout is at `/data/afk/products/afk/afk` on the hub. No session works in it: every landing goes into it. This is what it costs to get a working copy of your own, and what bites on the way.

Written because twelve sessions worked it out independently and eleven of them made the same wrong turn.

This page is the index. The text lives in the parts below, in
`architecture/checkout/`, each short enough to read whole. Read the first
before you clone; the rest when you reach what it covers. Edit the part, not
this page.

- [Cloning and running a checkout of your own](checkout/cloning-and-running-a-checkout-of-your-own.md): the recipe (clone, install, `serve.sh` on a port of your own), a Postgres of your own, where a Do proves its branch before landing, landing, your token, why not `EnterWorktree`, why not to symlink `node_modules`, and why not port 2351 or a peer's.
- [Driving and proving features on a pinned copy](checkout/driving-and-proving-features-on-a-pinned-copy.md): where a Do proves, why afk keeps no integration, and scripted sessions on a copy of afk: landings, Verify rounds, peers' messages, usage limits, memory and failed starts on cue, and browser-only states.
- [Driving a hub's sign-in on a server of your own](checkout/driving-a-hubs-sign-in-on-a-server-of-your-own.md): a hub's people route, what each person reaches and what their pages draw, two people talking to an agent, and approvals, held settings and Audit.
- [Production builds and the store a scratch server opens](checkout/production-builds-and-the-store-a-scratch-server-opens.md): why nothing runs `next dev`, why `HARNESS_DB` is not inherited, `AFK_URL`, a copy of the real board, `AFK_HOME`, and where accounts and credentials are written.
- [The suite: npx vitest run](checkout/the-suite-npx-vitest-run.md): how long it takes, where its checks run, proving a red is not yours, and the one red that is about your machine.
- [Looking at a UI change: the browser and the iPhone](checkout/looking-at-a-ui-change-the-browser-and-the-iphone.md): the session's own MCP browser, a simulator, a headless script, measuring jank, windowed lists, and a scratch server behind `tailscale serve`.
- [Reproducing the hub's accessibility read in a pod of your own](checkout/reproducing-the-hubs-accessibility-read-in-a-pod-of-your-own.md): the seeded copy `e2e/serve.sh` serves with `E2E_SEED=tier`, its own clock reading it as the hub's pod does, watching its walk, stopping it by its port, and bisecting a read that fails.
- [Placing a todo starts nothing, until you raise the ceiling](checkout/placing-a-todo-starts-nothing-until-you-raise-the-ceiling.md): the ready sweep, the local cell's ceiling, revives and the park bound.
- [afk's integration environment, its board and its database password](checkout/afks-integration-environment-its-board-and-its-database-password.md): what afk's `.afk/environment.yaml` declares for copies, why no integration follows main (AFK-5519), the release proof on staging, the password file, what a copy's board holds and the fixture products.
- [Ask checks, the work review and a live session on a scratch server](checkout/ask-checks-the-work-review-and-a-live-session-on-a-scratch-server.md): an ask's credential check and paste step, a reseed's OpenBao and accounts, the work review sweep, and starting real sessions and roles to look at.
- [Verifying and cleaning up](checkout/verifying-and-cleaning-up.md): sessions in runners, the store's promises, and what to remove when you land.
