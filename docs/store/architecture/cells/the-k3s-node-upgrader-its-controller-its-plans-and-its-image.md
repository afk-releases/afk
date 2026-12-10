<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The k3s node upgrader: its controller, its Plans and its image" (5fb70daf-3b86-4eb7-8358-83124a550f77); change it there. -->

# The k3s node upgrader: its controller, its Plans and its image

A one-node installation (Dev Squad's hub and cell on one Azure VM, AFK-13341's plan) upgrades its k3s and reboots its node only through k3s's system-upgrade-controller, from a Plan a delivery to the node's own target writes (AFK-13700 builds that delivery). AFK-13696 built the three parts it goes through. Each holds at a commit carrying AFK-13696's change; what the release train does holds from the `hub` delivery that carries it.

## The controller

`examples/vm/system/system-upgrade.yaml`, with its Plan CRD in `system-upgrade-crd.yaml` beside it, is upstream's v0.21.1 manifest in namespace `system-upgrade`, listed in `examples/vm/system/components.json`. It differs from upstream in three ways: each image by digest (the kubectl image too, which no admitted Plan uses); no drainer ClusterRole or binding, so a Plan asking to cordon or drain fails even past admission; and the namespace's `default` ServiceAccount, which a Plan's job runs as, mounts no token. It is a guardrail file. The node's bring-up applies it with the other system components.

## The node upgrader and its two Plans

`deploy/cluster-base/node-upgrader.yaml`, which `deploy/cluster-base/install.sh` renders where hub.env says `AFK_NODE_UPGRADER=true` (refusing it without `AFK_DELIVERERS_MINTED=true` and `AFK_HUB_ZOT_HOST`, the hub's Zot as a registry host), and only once namespace `system-upgrade` exists:
- **ServiceAccount `afk-node-upgrader`** in a namespace of its own, with no token Secret; afk's server mints an hour's token for it at each use through the minter Role rendered from `deliverer-minter.yaml`. Its Role in `system-upgrade` may create Plans, and get and patch `afk-node-upgrade` and `afk-node-reboot` by name, and nothing else.
- **ValidatingAdmissionPolicy `afk-node-upgrader`**, matched on that identity, admits only two Plans, in `system-upgrade`: `afk-node-upgrade`, at a k3s version (`v1.N.N+k3sN`), running the upgrade image with args `[upgrade]`; and `afk-node-reboot`, at a UTC hour (`YYYYMMDDHH`, the trigger for a new run), with args `[reboot]`. Both have `concurrency: 1`, the control-plane node selector, and the image `<AFK_HUB_ZOT_HOST>/afk/k3s-upgrade@sha256:<64 hex>`, never a tag. Their spec and container hold no other field (no cordon, drain, prepare, secret, volume, env, security context, service account, toleration or window), and their metadata no label, annotation, owner or finalizer, since the controller copies a Plan's labels and annotations onto its job.
- **ValidatingAdmissionPolicy `afk-node-plans`** refuses a Plan, made or changed, from every other identity, the cluster's admin included; the controller's status writes go to `plans/status`, which it doesn't match. Deleting a Plan stays a person's.
- `node-upgrader-check.sh` reads the identity's `kubectl auth can-i` answers in the bundle's check mode after each delivery. Both files are guardrail files, and `src/lib/guardrails/bundle-checks.test.ts` holds the check-mode block that runs it. `cell-agent/node-upgrader.kube.test.ts` holds each refusal against a real API server and the CRD the pack installs.

For Dev Squad's hub on AKS, `hub/hub.env` in afk-deploy leaves `AFK_NODE_UPGRADER` unset; the VM's own installation directory sets it.

## The k3s upgrade image

`images/k3s-upgrade/Dockerfile` is busybox with the k3s binary at `/opt/k3s`, fetched through `images/fetch.sh`, which refuses a binary whose sha256 isn't the pin's, and `node.sh`:
- `upgrade` finds the one k3s server or agent in the host's own PID namespace from `/host/proc`, replaces the binary it runs, and sends it SIGTERM, so systemd's `k3s.service` (Restart=always, KillMode=process) starts it on the new binary while pods run on. It does nothing where the node already runs that binary, and refuses to go back a version or skip a minor.
- `reboot` writes the boot it leaves to `/var/lib/afk-node/reboot-<plan hash>` and runs `systemctl reboot` in the host's namespaces. The controller runs the job again once the node is back, and a run on a later boot succeeds.

From the `hub` delivery that carries AFK-13696's change, the release train builds it as release image `k3s-upgrade` where the release target's deploy repo pins k3s at its main, in `<release target dir>/k3s.env` (`K3S_VERSION`, `K3S_SHA256_AMD64`, `K3S_SHA256_ARM64`; `readK3sPin` in `src/lib/cells/k3s-pin.ts`), for each platform the pin gives a sha256. The release's output names the pin's file, version and deploy commit, or says why it built none, and a pin that doesn't parse builds the release without it. Prepare's `release.json` names it as `afk/k3s-upgrade`, so the `hub` delivery publishes it into the hub's Zot, and the `ghcr` copy leaves it out (`NOT_PUBLISHED` in `src/lib/delivery/registry-copy.ts`), since no outside installation pulls it.
