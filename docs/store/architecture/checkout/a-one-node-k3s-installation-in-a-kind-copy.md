<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "A one-node k3s installation in a kind copy" (98992885-8a4a-4614-bfb6-e15ffe9ccd6a); change it there. -->

# A one-node k3s installation in a kind copy

A kind copy (`pinned_copy` with `kind: true`) holds one privileged pod with Docker, built for the local sample on kind. A proof that needs what only a one-node k3s installation shows, such as a k3s upgrade by a node delivery, a policy Cilium enforces against the node's own address, or an upgrade Plan, runs a k3s node as a container in that pod instead. It installs examples/vm's system parts there, and afk's cluster-base, hub and cell with `deploy/copy/install.sh`, from the commit the copy holds at `/work/afk`. AFK-13700's Do ran this on 29 Dec 2026 at afk 7c6a6ef, on an arm64 pod with 24 GiB and 8 CPUs; the whole install took about 17 minutes. AFK-13699's pre-flight had shown the node and the system step on 16 Dec.

Run everything by exec, `kubectl --kubeconfig <copy kubeconfig> --context <copy context> -n kind exec -i kind-0 -c docker -- /kind/sample '<command>'`, keep the scripts and their logs under `/work/node`, and start anything longer than a minute detached (`setsid nohup … &`) with its log in a file. A plain background job dies when its exec ends.

## The node

- **Image.** `ubuntu:24.04` with `lvm2 thin-provisioning-tools cryptsetup curl ca-certificates git jq python3 xz-utils iptables iproute2 kmod openssl`. Add k3s's release binary for the pod's arch from GitHub (`k3s-arm64`), checked against that release's `sha256sum-arm64.txt`, at `/usr/local/bin/k3s`, and link `kubectl` to it.
- **Configuration.** Run `examples/vm/node/render.sh examples/vm/node/node.env <dir>`. In its `config.yaml`, set `service-cidr` to `10.100.0.0/16` and `cluster-dns` to `10.100.0.10`, because the sandbox cluster's own Services hold 10.0.0.0/16. In `examples/vm/system/coredns.yaml` and `install.sh`, change `10.0.0.10` to `10.100.0.10` to match.
- **The container:**

  ```
  docker run -d --name afk-vm --hostname afk-hub-vm --privileged --restart always -v /dev:/dev --tmpfs /run --tmpfs /var/run \
    --add-host zot.afk.localhost:10.100.240.10 --add-host zot.copy.afk.localhost:10.100.240.12 \
    -v afkvm-k3s:/var/lib/rancher/k3s -v afkvm-kubelet:/var/lib/kubelet -v afkvm-local:/opt/local-path-provisioner -v /work:/work \
    -v <dir>/config.yaml:/etc/rancher/k3s/config.yaml:ro -v <registries.yaml>:/etc/rancher/k3s/registries.yaml:ro \
    -v <examples/vm/node/k3s.service>:/etc/systemd/system/k3s.service:ro -v <the copy's ca.crt>:/usr/local/share/ca-certificates/afk-copy.crt:ro <image> \
    sh -c "update-ca-certificates >/dev/null 2>&1; mount --make-rshared / && mkdir -p /var/lib/rancher/k3s/agent/etc/kubelet.conf.d && cp <dir>/kubelet.conf /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-afk.conf && exec /usr/local/bin/k3s server"
  ```

  - `--restart always` stands in for `k3s.service`'s `Restart=always`. A SIGTERM to k3s, as a k3s upgrade's job sends, ends the container, which then comes back on whatever binary is at `/usr/local/bin/k3s`. Every pod restarts with it, the hub included, which a VM's systemd (`KillMode=process`) doesn't do.
  - The unit file is mounted only so that a reader of the host's `ExecStart`, such as `images/k3s-upgrade/node.sh`, finds what it would find on the VM.
  - **Docker rewrites `/etc/hosts` at every start**, so the Zots' names go in with `--add-host`, never by editing the file.
  - **The local-path volume must sit outside the container's own layer.** A recreated container without it loses every claim, and its directories come back owned by root.
  - Read the node's address with `docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' afk-vm`, never assume it, since containers started earlier take the first addresses.
- **Kubeconfigs.** Inside the container, root's kubeconfig is k3s's own `k3s.yaml` with the name `default` changed to the context's name. The `sed` must also match the list item `- name: default`. For the pod's own kubectl, use the same file with the context named `copy` and the server `https://<node address>:6443`.

## The system parts and storage

- **Tools.** Put helm and node from the pod (`/usr/local/bin`) in `/opt/afk-sitting/{helm,node}/bin` inside the container.
- **The system parts.** In `examples/vm/system/system.env`, set `AFK_VM_NODE_IP` to the node's address, and `AFK_VM_DOOR_IP` and `AFK_VM_ENVIRONMENTS_IP` to two free addresses in 172.17.0.0/16 (.200, .201). Then run `AFK_CHARTS_DIR=/work/charts AFK_VM_PARTS="namespaces cilium network coredns admission upgrade topolvm" examples/vm/system/install.sh <system.env>` inside the container. It takes about a minute. Leave out Kata, binfmt, the workload-identity webhook and the disk CSI driver, which need nested virtualisation, `binfmt_misc` or Azure.
- **Storage.** Apply rancher's local-path-provisioner v0.0.31 manifest into `kube-system`, with its own namespace and StorageClass taken out. Add StorageClasses named `managed-csi` and `managed-csi-premium` on `rancher.io/local-path`, since the hub's values name those classes.
- **DNS.** examples/vm's CoreDNS imports no `coredns-custom`, so write the copy's rewrites into its Corefile after `ready`:
  - `zot.afk.localhost` to `zot.afk.svc.cluster.local`;
  - `zot.copy.afk.localhost` to `zot.afk-cell-copy.svc.cluster.local`;
  - `dex.afk.localhost` to `dex.dex.svc.cluster.local`;
  - `*.env.afk.localhost` to `afk-environments.envoy-gateway-system`;
  - everything else under `*.afk.localhost` to `afk-door.envoy-gateway-system`.

## The images

1. Run `deploy/local/images.sh` in `/work/afk`. With the copy's `AFK_LOCAL_IMAGES_FROM`, it fetches hub, runner, default and shell from the pod's registry into `deploy/local/.state/images`, builds `afk/agent`, and writes `.state/images.env`.
2. Package the cell chart: `AFK_AGENT_IMAGE="$AGENT_IMAGE" deploy/cell/package.sh` prints the version and sha256, and writes `deploy/cell/dist/afk-cell-<version>.tgz`.
3. `AFK_COPY_IMAGES` is a JSON list of `{name, from, digest, to, tag}`:
   - `hub`: the hub's digest;
   - `runner` and `builder`: both the runner layout's digest, read from its `index.json`, since a kind copy has no builder image;
   - `default`;
   - `chart`: `{digest: "", tag: <version>, version, sha256: "sha256:<hex>"}`.
4. Between the install's two phases, push each layout into the hub's Zot with `python3 -I deploy/cell/zot-copy.py layout:<dir> afk <repo> <tag> copy`, the agent at its own tag. Push the chart with `helm push <tgz> oci://127.0.0.1:<port>/afk/charts --insecure-skip-tls-verify` through a port-forward to `svc/zot`. The hub's Zot takes anonymous pushes from whoever reaches its port, which only the cluster's API allows.

A hub image can't be built in the pod. The hub's Dockerfile fetches from hosts the sandbox's allow-list refuses (kiro-cli's downloads, nodejs.org for node-pty's headers). So a change to the hub's code needs a new kind copy at the new commit, whose cell builds it.

## deploy/copy/install.sh

**Re-address the copy's directory**, in a copy of the checkout such as `/work/sit/afk`:
- `HUB_ZOT_IP` and `CELL_ZOT_IP` become 10.100.240.10 and .12, in `install.sh` and in the two values files;
- in the cell's values, 10.0.0.0/16 becomes 10.100.0.0/16;
- the cell's `apiServerCidrs` line becomes `webhookFromNode: true`, as a cell on the node's own API server is set.

**Replace the `node.yaml` DaemonSet step in `install.sh` with a no-op.** That step restarts a `containerd` unit, which a k3s container has none of, and the node container already carries the names and the CA.

**Make a credential directory** holding:
- `ca.crt` and `ca.key`: an EC key, CA:true, `nameConstraints = critical, permitted;DNS:afk.localhost`;
- `dex-password`.

**Run the phases:**
1. `AFK_COPY_PHASE=base` with `AFK_COPY_IMAGES`, `AFK_COPY_SOURCES` (a directory holding `charts/`, linked from `/work/charts`), `AFK_COPY_CREDENTIAL` and `AFK_COPY_SHA`.
2. Push the images (above).
3. `AFK_COPY_PHASE=rest`.

**Admit the cell agent to the node's API server.** At a commit before AFK-15215's change (afk 6487dab), whose cell chart renders `afk-cell-api-server` under `network.webhookFromNode: true`, the cell agent needs a CiliumNetworkPolicy in `afk-cell-copy` admitting `toEntities: [kube-apiserver]` on 6443, applied after the base phase. Without it the cell never joins: the API server is the node itself, and Cilium never matches a NetworkPolicy ipBlock to the `host` entity, so the agent's SYN reads `Policy denied … ->host` in `cilium-dbg monitor --type drop`.

**What the hub needs beyond the install** to read the hub's backups: `backupReader` is off in the copy's values. Two acts stand in for it:
- point `AFK_HUB_BACKUPS_URL` and `AFK_HUB_BACKUPS_PARTS` at a pod of your own answering the reader's JSON, with `kubectl set env`;
- admit it from `app: afk-hub` with a NetworkPolicy, since the namespace denies ingress by default.

## The store and a browser

**The store.** Reach the copy's store from the pod by a port-forward to `svc/afk-pg-rw`, with the `afk-pg-app` Secret's user and password read into the environment alone. Use `HARNESS_DB=postgres://…/afk_fixture?search_path=fixture&sslmode=require`; the server refuses an unencrypted connection. Then `npx tsx` scripts in `/work/afk` call the store's own functions, such as `putDeliveryTarget`, `updateDoc` then `setDocAccepted` on the Ops policy, `putDeliveryChain`, `updateClient` for a client's cell, and `setCellPause`. A cell is paused from its join until an Admin resumes it.

**Packages.** For those scripts, run `npx pnpm@<packageManager> install --frozen-lockfile --ignore-scripts`: node-pty's build fetches nodejs.org, which the sandbox refuses.

**Seeded repos.** The copy's remote refuses a push without a session's token. Move a seeded repo's main by `git fetch <clone> HEAD:refs/heads/main` into the bare repo, in the hub pod.

**A browser.** Run a pod of `mcr.microsoft.com/playwright:v<version>-noble` in `default`, at the version of the checkout's `playwright-core`, and copy `node_modules/.pnpm/playwright-core@<version>/node_modules/playwright-core` into it with `kubectl cp`. A hostPath mount is refused by examples/vm's admission.

**Sign-in.** Chrome puts every `*.localhost` name on loopback, so the driver script relays two ports:
- 127.0.0.1:9443 to `afk-door.envoy-gateway-system:443`, the board's `https://afk.localhost:9443`;
- 127.0.0.1:5556 to `dex.dex:5556`.

Each relay listens dual-stack (`host: "::"`). Sign in through Dex as `admin@afk.localhost` with `dex-password`, keep the storage state, and call the board's routes with `fetch` inside the page. Playwright's `request` API runs in Node, outside the relays.

**Sessions on the board.** The copy's cell admits one session (`sessionBudget: 1`), so end each Do once its turn is read (`POST /api/sessions/<id>/end`) before starting the next.
