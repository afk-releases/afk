<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Developing the Mac service" (4ebfdcd8-f559-4346-8ce7-cc60418523d2); change it there. -->

# Developing the Mac service

A Do changing `mac-agent/agent.mts` proves it with its branch's agent running in a throwaway VM on a VM host, joined to the Do's own copy and to no other board (AFK-1683). A branch's agent is code nobody has reviewed, so it never runs on a Mac itself: not as a person, nor as the Mac's own agent or a build user. This is part of [The Mac service](the-mac-service.md). Its VMs are those of [The Mac service's VM host](the-mac-services-vm-host-builds-and-tests-in-throwaway-vms.md).

## Asking for one

`own_environment` with `mac: true`, after a push, or `pinned_copy` with `mac: true` (AFK-5508):
1. It deploys the Do's copy: for `own_environment`, the copy that follows its branch ([Pinned copies of a product](pinned-copies-of-a-product.md)). On a hub, afk's copy is a hub of its own with a slim cell, in a virtual cluster in the cell serving afk's client. So the agent it serves at `/api/macs/agent-source` is the branch's.
2. Once that copy is deployed, it places one job of kind `agent` on the copy's own board (`openEnvironmentAgent`, `src/lib/mac-service/env-agent.ts`, keyed by the copy's name). The answer's `mac` is that job's report, and `mac_job` reads it.
3. Calling it again returns the same job while it is queued or running. After a push, the follow clock redeploys the following copy in place, and the agent in the VM stays joined: its next hello after the copy's restart is answered. A `do-*` copy keeps its home on an `emptyDir` (AFK-8179), but the keys its board signs with there, the Mac coordinator's `mac-service/coordinator.key` and `design-links.key`, come from the Secret `afk-integration-home-keys`, which the chart makes once per copy and keeps (`lookup` in `templates/secrets.yaml`), and which the server's init container `home-keys` installs into the home at each boot (AFK-9659). Where a copy refuses its agent anyway, as after the copy is made again or its Mac forgotten, the agent in the VM logs `coordinator: <route>: 403 afk refused this request: that token is no Mac's in afk's pool.` at every poll, which reaches the job's log. The next `mac: true` reads that as the newest line of the log (`refusedAgent`), stops the job, which frees the host's build slot, and places a new VM, and the answer's `mac` names the stopped job under `replaced` (AFK-9659). A job whose stop is already asked is never handed back, stopped again or replaced again, so asking twice while the host still ends the old VM places one new agent, not two. This runs in the hub's process, on Dev Squad's hub since the `hub` delivery that carried it at 02:23 UTC on 24 Nov 2026 (afk c2c36bc); on a hub without it, stop the refused job with `mac_job`, then ask for `mac: true` again.

The job ends, and its VM is deleted, when the copy goes (`endCopy` stops it, through `closeEnvironmentAgents`): at landing, at close, when the todo is taken off Activity, on `remove: true` or `end`, once the Do rests or parks on anything but its own Verify or landing, or 24 hours after the copy's first deploy. If the agent in the VM dies, the job fails, and the next `mac: true` places a new one.

In the environment's own board, the VM is a Mac named "New Mac" holding the VM and simulator roles. A lease or build asked of that board runs through it. No VM nests another VM, so its builds run inside its own VM as its own user. It has no root helper, so it does so only as a guest (AFK-9550): its agent counts itself one where `kern.hv_vmm_present` is 1 and `AFK_ENV_MAC` is set, and the environment's board marks its row `guest` at the join, because it joined with an `afkenvmac1.` code, and never from its hello. A row a re-seed brings back from a hello reads no guest, and its builds and leases wait.

## Where it runs

- **Placement.** Only on a Mac that holds the VM role and offers a VM image, an Xcode whose path is `tart:` (`lacks` in `placement.ts`). Elsewhere it is refused at once ("a VM image, since a branch's agent runs only in a VM").
- **On the Mac.** The agent refuses the job unless it builds in VMs (`envAgent` in `mac-agent/agent.mts`). It boots a VM as for a build (`VmPlace.boot`), with the same egress list, proxy and fence. It holds a build slot, one of the host's two VMs, for as long as the job runs. While it runs, the host's own agent doesn't update itself, since it updates only when idle.

## The join

The hub mints the environment's join code as it hands the job over, and never stores it (`withEgress` in `coordinator.ts`, `mintEnvironmentJoinCode`):

```
afkenvmac1.<environment host>.<new Mac id>.<expiry>.<signature>
```

- It is signed with the hub's environment key, the one its driver tokens are signed with, under a prefix of its own. So neither kind of token is ever read as the other.
- It names one environment host and lasts an hour. Laurence chose this on 25 Oct 2026: one environment, one use, an hour.
- The environment's `join()` takes it beside its own codes (`readJoinCode` → `environmentJoinOf` in `environment-driver.ts`). Only a board that holds that hub's key as `AFK_ENVIRONMENT_DRIVER_KEY`, with its own host as `AFK_ENVIRONMENT_HOST`, accepts it. Every real board refuses it, a staging hub included: it holds the key of the hub that delivers it only to take that hub's journey replays (`AFK_ENVIRONMENT_STAGING`, AFK-6584).
- It is single use the way a board's own codes are: once the Mac has a row, it has joined.

The code reaches the VM on the exec's stdin, never on a command line. The VM's script (`ENV_AGENT_SCRIPT`):
1. trades the code with a certificate request named `afk-mac:<id>`;
2. keeps the token in a mode-600 file and the key and certificate in `identity.pem`;
3. fetches the agent the environment serves;
4. runs it in a loop, fetching it again whenever it exits.

## The door

An environment's machines door is a ClusterIP in its own virtual cluster that nothing outside reaches (`deploy/integration/chart`, `machines.yaml`). The VM reaches it only through its host:

1. **The environment reports its door.** At boot and hourly, it writes `mac-door` (its `AFK_URL`, `https://afk-machines.<namespace>.svc:8443`) and `mac-door-ca` (the public certificate from `AFK_CELLS_CA_DIR/ca.crt`, never the key) into `afk-environment-report` (`environment-report.ts`). Every writer of that ConfigMap merges its own keys. The hub reads it through the cell's agent (`env-report`).
2. **The host forwards.** The agent listens on the host's side of the VM's bridge, as for a build's forwards, as the service `environment` on port 8443. The VM's hosts file maps the door's name to that address. Curl, git and node trust the door's CA alone (`--cacert`, `GIT_SSL_CAINFO`, `NODE_EXTRA_CA_CERTS`).
3. **The hub picks the door.** Each connection comes up the Mac's own channel, `/mac-forward/<job>/environment/8443`. The hub takes it only for an `agent` job running on that Mac (`environmentDoorOf`), and asks the cell serving the environment for a pipe (`env-door`). Neither the Mac nor the VM ever names an address. Laurence accepted this widening of a Mac's token on 25 Oct 2026.
4. **The cell pipes it.** The cell's agent connects to the door as the virtual cluster's syncer names it, `afk-machines-x-<namespace>-x-vcluster.<namespace>.svc:8443` (`environmentDoorHost`). It dials the hub's side port back at `/api/cells/agent/env-door/<stream>` with its own certificate and token (`envDoor`). That is a websocket upgrade it speaks no frames on: the doors between carry an upgraded connection unread, and the hub answers the upgrade itself (`acceptCellPipe`). The hub takes a pipe only on a stream it asked of that very cell. A Mac check's held services on a hub come back on the same route (`check-service`, AFK-3650), through the same `openCellPipe`.

TLS runs end to end between the VM and the environment's nginx. Nothing in between reads it.

## Before pods

[Running one against a scratch server](mac-service/paths-scratch-servers-proving-scripts-and-the-disk-budget.md) in *The Mac service* is the way from before pods: a scratch agent run as the user on the M5. That way goes with the M5's Mac shape (AFK-2282).
