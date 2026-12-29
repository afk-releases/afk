# Trying afk on a laptop: a hub and a cell in one kind cluster

This guide installs afk in the shape it runs on Kubernetes, a **hub** and a
**cell**, in one [kind](https://kind.sigs.k8s.io) cluster on your own
machine. Your sessions run in pods in the cell. Each session reaches the
internet only through the cell's egress gateway, and holds no readable
credential: the gateway swaps the Claude key into its requests. Work lands on
the hub's own git remote. How the pieces fit together is
[afk on a page](store/architecture/afk-on-a-page-its-trust-boundaries-and-data-flows.md).

**This is for trying afk, not for running it.**
- Nothing is backed up until you turn on its nightly export
  (`AFK_LOCAL_BACKUPS=1`, below).
- TLS is self-signed.
- Every secret sits in the same cluster as what it guards, including
  OpenBao's seal key. The board keeps its own secrets (model account tokens,
  connections' and delivery credentials, its Apps' keys) in OpenBao, as a
  hub does.
- When you're done, tear it down.

To run afk for real, see [INSTALL.md](INSTALL.md).

## What you need

- **Docker**, with about **16 GiB of memory, 6 CPUs and 60 GiB of disk** it
  can give the cluster. On macOS, use a Colima profile of its own, so the
  cluster can't crowd out anything else you run in Docker:

  ```bash
  colima start -p afk-local --activate=false --cpus 6 --memory 16 --disk 100 --runtime docker
  export DOCKER_CONTEXT=colima-afk-local   # in the shell you run the sample from
  ```

  `--activate=false` leaves Docker's current context where it was, so
  anything else you run in Docker keeps its own VM. Without it, Colima
  makes the new profile every terminal's default.

  On Linux, your own Docker Engine is fine. 16 GiB runs a Do at a time;
  [*How many Dos it runs at once*](#how-many-dos-it-runs-at-once) says how
  to size the VM for more.
- **Docker's buildx plugin**, only where you run the sample from a checkout
  of afk's own repo, which builds afk's images. A checkout of
  afk-releases/afk pulls them, and needs none. Docker Desktop bundles it;
  Homebrew's `docker` and a bare Docker Engine don't.
- **kind** (v0.33 or later), **kubectl**, **helm** (v4), **python3**,
  **openssl**, **git** and **curl**.

  On macOS, all of them but python3, openssl, git and curl, which macOS
  already has:

  ```bash
  brew install colima docker docker-buildx kind kubectl helm
  mkdir -p ~/.docker/cli-plugins && ln -sfn "$(brew --prefix)/lib/docker/cli-plugins/docker-buildx" ~/.docker/cli-plugins/docker-buildx
  ```

  The second line lets `docker` find Homebrew's buildx. On Linux, install
  Docker Engine's buildx plugin (`docker-buildx-plugin` from Docker's
  repository) beside the rest.
  `deploy/local/up.sh` checks for each before its first step, and stops
  naming any that is missing.
- **Ports 9443 and 5556** free on 127.0.0.1. The board answers on 9443 and
  the bundled sign-in on 5556, both on your machine's loopback alone.
  Don't move either below 1024: Docker Desktop's and Colima's port
  forwarders bind a privileged port on every interface, which would put the
  sample on your network.
- **A model account** for sessions, either of these:
  - an **Anthropic API key** (create one at console.anthropic.com, ideally in
    a workspace of its own with a small spend limit);
  - your own **Claude subscription**, through `claude setup-token`. On a
    laptop install that only you use, that is within the rule
    [PROVIDERS.md](PROVIDERS.md) gives.

Nothing else is needed: no cloud account, no DNS change, no GitHub App and
no identity provider of your own.

## What you get, and why

| Choice | Why |
|---|---|
| **kind**, not k3d | kind runs upstream Kubernetes (here 1.37, the newest kind publishes, which afk's version matrix passes), so the cell's fence and admission policies behave as they do on a hub. It needs nothing but Docker, it runs on macOS (Apple silicon and Intel) and on Linux, and it publishes a node's ports on the host's loopback. k3d's k3s is lighter, but it bundles Traefik and its own load balancer, which this sample would have to switch off to put afk's own door in front. |
| Hostnames under **`afk.localhost`** | Browsers send every `*.localhost` name to your own machine, so no DNS change is needed. Inside the cluster, CoreDNS answers the same names, so a pod reaches the door and the sign-in at the URLs your browser uses. |
| **A CA of the sample's own** | The CA signs every certificate here. It may sign names under `afk.localhost` and nothing else (its name constraints), so trusting it in your browser trusts no other site. Trusting it is the one manual step. |
| **Dex** for sign-in | A small OpenID Connect provider with a static user, `admin@afk.localhost`, whose password is generated at install. That user is the hub's first Admin. Colleagues you name get a user each, by their email (*Colleagues, each as themselves*, below). afk takes any OIDC issuer, so a real installation names its own provider instead. |
| **OpenBao on a static seal** | The cell's egress gateway reads the Claude key from OpenBao, which is what keeps the key out of the session's pod. OpenBao therefore runs as it does on a hub, with recovery keys and `init.py`, `board.py` and `cells.py` as they are, and holds the board's own secrets too. Only the seal differs: a key in the cluster rather than a cloud key vault. Running without OpenBao would have meant a cell with no gateway, whose sessions hold their key. |
| **The cluster's own storage** | kind's `standard` local-path class. Everything is gone at teardown. |
| **The hub's own git remote** | Products' repos live on the hub, and work lands on their main there. There is no git of record and no GitHub App. |
| **Images pulled, signed** | A checkout of afk-releases/afk pulls the hub, the runner, the default toolchain, the shell image your terminal runs in and the cell chart afk published for its commit, for your machine's platform alone, and the cell agent's image whole, each checked against afk's release key before anything is written. A checkout of afk's own repo builds them from HEAD instead. |

## How many Dos it runs at once

The cell places its sessions by Kubernetes on its one node, which runs as
many Dos as fit beside the sample's own parts and 4 GiB it keeps free for
roles, Verifies and checks, and a Do that doesn't fit waits for one to
finish. A Do asks for 4.5 GiB until afk has learned its size from earlier
ones. The sample's own parts (the hub, its Postgres, OpenBao,
CloudNativePG, the two Zots, the egress gateway, the door, Kubernetes' own,
Calico and your terminal's pod) ask for about 10.9 GiB, the server's 3 GiB
and Calico's 288 MiB among them, so Kubernetes never evicts them for a
session. Your terminal takes no priority over a Do: it is only
counted beside them. What they use is far less: the version matrix read
about 1.8 GiB in all through four scripted Dos (the hub's Zot 536 MiB at its
most, the hub 326 MiB, its Postgres 275 MiB, the cell's Zot 88 MiB, the
cell's agent 79 MiB, Envoy Gateway 61 MiB, each egress gateway 47 MiB, each
door proxy 42 MiB, OpenBao 34 MiB, each resolver 14 MiB). Only the
resolvers' limit (64 MiB) is set from it: the rest keep what a real board,
its images, its environments and its sessions' traffic need, which scripted
Dos never load. A role's session, a Verify or a landing's check starts
in the room kept free rather than evict a Do; only where more of them come
at once than it holds, or a conversation you start finds none, does one
preempt a Do, which comes back once there's room.

| Your Mac | The VM | For sessions | Of it for Dos | Dos at 4.5 GiB |
|---|---|---|---|---|
| 24 GiB | `--cpus 6 --memory 16` | 5.1 GiB | 1.1 GiB | 1 |
| 32 GiB | `--cpus 8 --memory 24` | 13.1 GiB | 9.1 GiB | 2 |
| 48 GiB | `--cpus 10 --memory 40` | 29.1 GiB | 25.1 GiB | 5 |

*For sessions* is what `up.sh` gives the cell beside the sample's
requests, and *of it for Dos* what is left beside the 4 GiB it keeps. How
many Dos that holds is set by each product's learned size: the last
column is a product's Dos before afk has learned theirs, at the 4.5 GiB
default. A cell with no Do running always takes one, so a 16 GiB VM runs
one Do at a time, asking the 1.1 GiB beside the reserve with the rest of
the node as its limit, and its Verify starts beside a role's idle session
by asking the room left beside it. A 32 GB machine's VM is 22 to 24 GiB,
and a 48 GB machine's about 40 GiB.

**The percentile a Do is sized at.** A learned size is a percentile of
what the product's recent Dos used: over their last 50 lives in the past
14 days, each 10-minute window's use shared among the Dos running in it.
The sample's cell reads the 50th percentile, the median, so a Do asks
what its product's Dos typically use. A hosted cell reads the 95th, which
reserves room for most of a Do's peaks, where a cell can add a node for
them; the sample's one node can't grow, so reserving every Do's peak would
only keep Dos waiting for room they rarely use. At the median more Dos fit
at once, and a Do that grows past its request is held by what the sample
already does: it grows in place where the node has room, on Kubernetes
1.37 Memory QoS slows it past `memory.high`, and one stalled there for 10
minutes is moved, asking more (*The version matrix*, below). So a lower
percentile runs more Dos at once and moves more of them, and a higher one
fewer of each. To set another, a whole number from 50 to 99:

```bash
AFK_LOCAL_LEARNED_PERCENTILE=75 deploy/local/up.sh
```

`up.sh` reads it at every run, as it does `AFK_LOCAL_MEMORY_GIB`, so set it
for every run or not at all: a run without it goes back to the median.
`up.sh --start` changes nothing, so a restart keeps the last run's.
What a run sets for the cell holds once it ends, even where the cell's
agent upgrades itself during the run to the chart the run publishes: the
cell's install waits for that upgrade to settle, and installs again where
the upgrade lands after it, so the cell's newest release carries the run's
values, and the run says which happened (AFK-14622).

### What six replayed Dos showed

On 27 Nov 2026 a run played back six real Dos and an exploration on a
22 GiB, 8-CPU sample (a Linux VM, as Colima's is), each a scripted session
holding the memory, page cache and CPU its real life held every 10 s, an
hour about its peak (`deploy/local/replay.sh`, `replay-profiles.json`).
The lives came from a week of afk's own work: the heaviest Do of the week
(12 GiB held at its peak, during a suite), Dos at the 90th, 75th, 50th
(two) and 25th percentile (4.5, 4.2, 2.7 and 2.2 GiB), and the heaviest
exploration (6.4 GiB).

- **As `up.sh` sizes it** (round 1, which ended with its machine three Dos
  in), the cell ran one Do at a time, an exploration beside it, and the
  rest waited their turn. The heaviest Do
  grew past its request, was evicted at 7.6 GiB and came back asking
  15.5 GiB, more than the node holds beside the sample's own parts, so it
  never fitted again and held the cell's one turn until it was ended. afk
  now asks a moved Do no more than the node has room for (AFK-10742). A Do
  that needs that much needs a VM of 32 GiB or more.
- **With every session handed over at once** (round 2, each Do's request
  held to 1 GiB by an installation's size for the product, and peaks
  aligned), the node held all seven until the peaks
  met at 24.4 GiB of working set; then the kubelet evicted the heaviest Do
  and the 90th-percentile one. The other four Dos ran to their ends
  within 3% of their recorded time and the exploration through its whole
  life, each with under 0.2 s stalled on memory and `memory.high` never
  reached.
- **At learned sizes at the 95th percentile**, as `up.sh` sized them
  before the median (29 Nov 2026, on a 22 GiB,
  8-CPU sample at afk 321ede9, after ten short lives of each of the five
  typical Dos taught afk their sizes, then peaks aligned): the Dos asked
  2,560 MiB (25th percentile), 2,816 MiB (the two 50th) and 4,608 and
  4,864 MiB (75th and 90th). The cell ran two Dos at once, the 25th
  percentile's beside each 50th's in turn, and the 75th and 90th one at
  a time. All five ran to their ends, with none evicted, killed for
  memory or moved, and none stalled on memory. Each grew in place to its
  working set and a quarter (at most 6,400 MiB). The node's working set
  peaked at 10.6 GiB of its 22, and never had less than 11.4 GiB free.
- **The sample's own parts** held the node at about 4 GiB with no session
  running, Kubernetes' own included, and under that load each stayed well
  inside its limit (the hub at most 471 MiB, its Postgres 269 MiB), against
  their 10.7 GiB of requests.

How many Dos run at once follows from one rule. afk hands a Do to a cell
with no Do running however full it is. It hands over each later one only
while every session Running or starting there, conversations included, and the new
Do, each with its pod's overhead, fit in what `up.sh` gave sessions less
the 4 GiB kept. At 22 GiB that is about 7,224 MiB (22,528 less the sample's
own 11,208 and the 4,096 kept), shared by Dos and conversations. At the
sizes those Dos learned at the 95th percentile, two of the smaller
typical Dos (2,560 and 2,816 MiB) fit in it, beside a person's
exploration at the conversation default of 1,536 MiB or at its product's
learned size where that is as small. A pair that includes the 90th
percentile Do doesn't fit, nor the 50th and 75th. The 25th and 75th fit
by 56 MiB with nothing else running, but not beside a conversation or once
the 25th has grown in place, as it had in the replay (to 3,328 MiB). The 6.4 GiB exploration above leaves room for
one Do beside it. The sample's own 10.9 GiB are its parts at their limits,
set for their peaks rather than the 4 GiB they average, so the node keeps
room it doesn't use: that is what keeps a Do from being evicted, where
round 2's seven at once were not. The whole mix, the heaviest Do included,
would have needed about 30 GiB at its peak, which a 40 GiB VM holds; that
wasn't run.

What a replay can't show: disk and network load, anything a real Do does
differently under pressure, and a session's model or browser work beyond
what its tree held. Each life's page cache (5.3 GiB at most) fitted on its
session's disk, so none was cut.

**The image build.** From a checkout of afk's own repo, `up.sh` builds
afk's images in the same VM, beside
the running sample. The hub image's build peaks at about 5.3 GiB, the
build and BuildKit together (afk's own builds of it read 4.5 to 5.4 GiB).
16 GiB covers it beside the sample. It leaves Next's type check out, as
afk's release builds do: the check now outgrows Node's default heap of
about 4 GiB however big the VM, and every commit on main has passed afk's
own type check already.

Leave macOS at least 8 GiB. Give the VM its size when Colima starts it,
in place of the `--cpus` and `--memory` under *What you need*; to resize
it, stop the sample (*Stopping and starting*), `colima stop -p afk-local`,
start it again at the new size, and rerun `up.sh`.

`up.sh` reads the memory and CPUs Docker reports at every run. It gives the
cell's sessions the memory left beside the sample's own parts, and no
more, which afk hands Dos over in less the 4 GiB it keeps, each at its
product's learned size; it counts no Dos itself. It prints what it chose
(`✓ 13.1 GiB for sessions in 24.0 GiB and 8 CPUs, Dos at their learned
sizes, keeping 4.0 GiB for roles, Verifies and checks`), and
refuses a VM that leaves the sessions less than one conversation's
1.5 GiB. `AFK_LOCAL_MEMORY_GIB` and `AFK_LOCAL_CPUS` give it
other figures to count by, so set them for every run or not at all. As
with the percentile, the cell's sizing holds over the agent's own upgrade
during the run. Where
`AFK_LOCAL_MEMORY_GIB` is less than Docker reports, as where Docker runs in
a container with a lower limit than its machine's, the kubelet also holds
back the difference when the cluster is made, raising each eviction
threshold by it, so the node evicts as a machine of that size would.

## 1. Bring it up

From a clone of afk, which is public, so the clone needs no account:

```bash
git clone https://github.com/afk-releases/afk && cd afk
git checkout <a public commit a release names>
deploy/local/up.sh
```

**It pulls afk's published release** for the commit you checked out. Each
public commit's `Published-from:` trailer names the commit of afk's own
`main` it mirrors, and only released versions are published, so check out
one a release names: `up.sh` stops at any other and lists those it found,
as `<public commit> (afk <commit>)`. Then it:

1. reads the version index at `ghcr.io/afk-releases/afk/release:<commit>`,
   with no sign-in, and takes the release key it carries only where the
   key's fingerprint is the one your checkout's
   [INSTALL.md](INSTALL.md#afks-published-releases-on-ghcrio) gives;
2. checks the signature of every image and of the cell chart against that
   key, and that each is for the afk commit your checkout mirrors (the cell
   chart and its agent image for one from the last that changed the chart
   up to it, read from your checkout's history, so clone it whole), and
   stops before anything is written where one doesn't hold, naming the
   image;
3. pulls the hub, runner, default and shell images for your machine's
   platform alone, the cell agent's image whole, since the chart names it
   by its index's digest, and the release's own `afk-cell` chart, into
   `deploy/local/.state/images` (about 2.4 GiB on amd64).

Nothing is built. `AFK_LOCAL_RELEASES_FROM` names another registry and
prefix holding the same releases, such as a mirror of your own. Behind a
company's proxy, the pull goes through `AFK_PROXY` and trusts
`AFK_CA_BUNDLE` (*Behind a company's proxy*, below).

From a checkout of afk's own repo, `up.sh` builds from your checkout's
**HEAD** instead, and ignores anything you haven't committed.

**To move a sample you built onto afk's releases**, fetch the public repo
into the same checkout and check out a released commit at or past the one
the sample runs (`/api/version` shows it), since a release older than that
would take its store backwards:

```bash
git fetch https://github.com/afk-releases/afk main
git checkout --detach <a public commit a release names>
deploy/local/up.sh
```

`deploy/local/.state` is ignored by git, so the checkout leaves it, and
the board, its people, the CA and the backups' keys go on as they were. Commit
or stash anything you changed first, as `git checkout` asks, and fetch into
a whole clone, never a shallow one, since the pull reads the public history.
Where the sample built a layout under the name the release gives it (the
cell agent's tag is the commit that last changed the chart, which can be
one you built), the pull fetches the release's over it. Nothing is built
from then on, so the builder `afk-local` and its cache (up to
`AFK_LOCAL_BUILD_CACHE_GIB`) sit unused: `docker buildx rm afk-local` gives
their disk back.

Whether it pulls or builds, `up.sh` runs afk's own install scripts where a
hub on Azure would: `deploy/cluster-base/install.sh`, `deploy/hub/install.sh`, OpenBao's
`init.py`, `board.py` and `cells.py`, and `deploy/cell/install.sh`, all against the hub
directory [`deploy/local/hub`](../deploy/local/README.md). Around them it does
what a cloud gives a hub and a laptop doesn't:

1. **The CA:** it makes the sample's CA, puts its key in the cluster and
   deletes the local copy.
2. **The cluster:** it creates `afk-local`, with context `kind-afk-local`.
   The node is told the two Zots' names and trusts the CA. CoreDNS answers
   `*.afk.localhost` inside the cluster, and answers every IPv6 (AAAA)
   lookup itself with no records, since the cluster is IPv4-only: a
   resolver in Docker's VM that stalls IPv6 lookups can't fail a pod's
   lookup of an outside name. Its network is Calico's
   (`deploy/local/calico.yaml`, every image pinned by digest), not kind's
   own kindnet, so every pod, each session's included, is held to its
   NetworkPolicies from the moment it starts, and a session reaches
   nothing past the cell's gateway. A sample made with kindnet moves to
   Calico on its next `up.sh`, which restarts its node once and keeps
   everything; `up.sh` stops rather than leave kindnet in place. Its kubelet evicts slightly below
   the kernel's own reclaim point (`vm.min_free_kbytes`), as Kubernetes' swap
   guide recommends, with a soft threshold of 512 MiB held for 90 s before
   that. Where Docker's VM has swap, a session past its request may swap
   (`LimitedSwap`) and slows rather than moving. Where it has none, a
   session past its request grows where it is instead, while its node has
   room: Kubernetes can't resize a pod that may swap. A Colima VM has none
   of its own, so on one `up.sh` gives it swap before it makes the cluster:
   half the memory Docker reports, as a file on the Docker volume
   `afk-local-swap`, encrypted with a key it makes from `/dev/urandom` and
   never writes down. The replay of 27 Nov 2026 saw aligned peaks reach
   24.4 GiB of working set on a 22 GiB node, which that covers at the cost
   of disk alone, where every GiB given to the VM stays with the VM. The
   trade is that a session past its request then swaps and slows, rather
   than growing in place. The kernel forgets the swap, and its key, at each
   boot of the VM, so `up.sh --start` and a later `up.sh` make it again with
   a new key. `AFK_LOCAL_SWAP_GIB` sets its size in GiB, and 0 gives the VM
   none from then on. Elsewhere `up.sh` adds swap only where
   `AFK_LOCAL_SWAP_GIB` names some, since a Linux host's swap is its own.
   Where none can be added it says why, and the kubelet keeps `NoSwap`.
   On its 1.37 node it also turns on Memory QoS: a session's
   `memory.high` sits at its request plus 0.4 of the rest of the node, about
   9.1 GiB on a 16 GiB VM and 11.5 GiB on a 22 GiB one. Past it the session
   slows rather than taking the node to eviction, and once it has stalled
   there for 10 minutes afk moves it to a pod asking more. Settings › Cells
   says which of these the sample got. `AFK_LOCAL_THROTTLE` sets that 0.4,
   `AFK_LOCAL_KUBELET=swap` leaves throttling off, `AFK_LOCAL_KUBELET=plain`
   keeps kind's kubelet as it comes, with no swap, and
   `AFK_LOCAL_NODE_IMAGE` names another kind node image. Each is read only
   when the cluster is made, so a sample made before `up.sh` gave a Colima
   VM swap keeps `NoSwap` until it is made again, by an export and an
   import that keep everything (*Backups, and restoring*), or by `down.sh`
   and `up.sh`, which keep nothing. Nothing forces it. A
   node before 1.36 has no MutatingAdmissionPolicy, so there the cell places
   its pods by its agent's webhook; *The version matrix*, below, says what
   each version does.

   On a Colima VM, before the node starts, `up.sh` also raises two of the
   kernel's inotify limits to floors of its own: `fs.inotify.max_user_instances`
   to 1024 and `fs.inotify.max_user_watches` to 1048576. It never lowers one
   that is already higher. Envoy opens an inotify instance for each file it
   watches for its config and the cell's secrets, so the cell's gateway
   needs more of them as the cell holds more credentials and routes. Its two
   replicas both run as uid 101 on the sample's one kernel, so they share
   one budget. At the kernel's usual 128 instances a replica can run out,
   abort on `inotify_fd_ >= 0` and crash-loop, and then a session waits on
   the gateway to carry its route. A boot of the VM puts the limits back, so
   `up.sh --start` and every later `up.sh` raise them again. Elsewhere,
   where the kernel is a Linux host's own or a kind copy's node's, `up.sh`
   only says which limit is below its floor, and `AFK_LOCAL_INOTIFY=1`
   raises them there too. `AFK_LOCAL_INOTIFY=0` never raises them. Where
   `up.sh` can't raise them, it says why and brings the sample up anyway.
3. **The cluster base:** cert-manager, CloudNativePG, External Secrets,
   agent-sandbox, Envoy Gateway and vcluster's pin, at the versions afk pins.
   The only difference from a hub is the sample's own issuer.
4. **Dex.**
5. **The images:** the hub, the runner, the default toolchain, the shell
   image your terminal runs in and the cell agent's own image, which the
   cell's chart runs the agent from, built in a BuildKit container of their
   own (`afk-local`).
6. **The hub:** OpenBao, then the afk-hub chart (the board's server, its
   door, its Postgres and its Zot). It then copies the images into the hub's
   Zot and initialises OpenBao. OpenBao's recovery keys stay in
   `deploy/local/.state/openbao-init.txt`, where a hub's would go to a
   password manager. It sets OpenBao up for the board with
   `deploy/hub/openbao/board.py`, so the board's server keeps its own
   secrets there, then for cells with `cells.py`. Its Postgres serves
   `query_history`, the tool with which the board's roles and explorations
   read the board's own records in SQL, through the same two roles a hub
   has, and on the same terms: read-only, a 10 s statement timeout and a
   1 GB temp file limit. A sample made before it served
   `query_history` gets them at its next `up.sh`, which gives the roles
   their settings in Postgres once and restarts the board's server to
   grant them, with nothing made again.
7. **The cell:** the afk-cell chart, joined to the hub. Its egress gateway,
   its sessions' resolver, its NetworkPolicies and its fence are as they are
   in a hosted cell.

It takes about **10 minutes** the first time, mostly building the
images, and a few minutes on a rerun. Rerun it after a failure, or after a
new commit, to rebuild the images and upgrade the hub and the cell to them.

**The first rerun on a sample made with kindnet** (before AFK-10529)
moves it to Calico. It installs Calico beside kindnet, deletes kindnet's
DaemonSet and CNI config, then stops and starts the node once, as
`stop.sh` and `up.sh --start` do, so every pod's network is made again
under Calico. Every volume stays: the board, afk-pg, OpenBao and each
session's claim. For a minute or two nothing in the sample answers, and
`up.sh` waits until every pod the restart brought back is running and
ready before it upgrades anything. A Do running then loses its pod, and
afk starts it again on a new one once the cell's agent is back, from the
start of the turn it was in: on a kind copy, 35 seconds after the restart.
Where kindnet is still there after the restart, or the node isn't Ready,
`up.sh` stops with a ✗ rather than carry on: run it again.

### Behind a company's proxy

A managed laptop often reaches the internet only through its company's
proxy, which may inspect TLS with a CA of the company's own. Before
`up.sh`, set four keys, in `deploy/local/hub/hub.env` or in the shell you
run it from:

| Key | What it is |
|---|---|
| `AFK_PROXY` | The proxy, as `http://host:port`, at the address Docker's VM reaches it: not `127.0.0.1`, which inside the VM is the VM's own. A proxy on your own machine is at the address your Docker gives the host, such as Docker Desktop's `host.docker.internal`. |
| `AFK_PROXY_ADDRESS` | Only where `AFK_PROXY` names the proxy by a hostname: its one IPv4 or IPv6 address, as the cluster's pods reach it, which your terminal is let through to. Empty, your terminal reaches a proxy named by a hostname only where it is at a public address. |
| `AFK_NO_PROXY` | Hosts that go past it, comma-separated: a name, or a suffix such as `.corp.example`. The sample's own names (`*.localhost` and the cluster's) always do. |
| `AFK_CA_BUNDLE` | A file of PEM certificates: the CA the proxy inspects TLS with. Leave it empty where the proxy doesn't inspect. With no `AFK_PROXY`, the CA your network re-signs TLS with (below). |

That one setting reaches everything in Docker's VM and the cluster that
leaves your machine:
- the image builds: BuildKit's pulls, and every build step, whose image
  then trusts the CA;
- the kind node's image pulls;
- afk's server on the hub, its git included, which trusts the CA beside
  the system's roots, for a git of record reached through the proxy;
- the cell's egress gateway, which chains through the proxy, so every
  session's, check's and toolchain build's request does too. Their pods
  trust the CA beside the gateway's own, since a host the gateway tunnels
  meets the proxy's certificate;
- the cell's Zot, as it mirrors the public registries, and its BuildKit:
  its own pulls, and the steps of the delivery, environment and release
  builds it runs, which get the proxy as build args and trust the CA;
- your terminal (*Your terminal*, below), which is let through to the
  proxy's one address and port alone and trusts the CA beside the public
  roots, though the proxy is inside the ranges it is otherwise kept from.

Your proxy must let through the hosts the cell's base list names for what
you use: the package and image registries, GitHub, and for the daily
vulnerability scans the scanners' databases. The scans fetch Trivy's from
`mirror.gcr.io`, and from `ghcr.io` with `pkg-containers.githubusercontent.com`
where your proxy refuses the first, so either way serves them; with neither
let through, each scan fails with Trivy's `failed to download vulnerability
DB`.

What runs on your machine itself is yours to have set up already, as your
company sets up every tool on it: `helm` and `curl` as `up.sh` runs them,
and Docker's own pulls. `up.sh` changes none of them.

The proxy takes no sign-in. Where yours asks for one, run a local relay,
such as px or cntlm, that signs in with a service identity your company
issues for afk, never with your own: an agent never signs in as a person.
Point `AFK_PROXY` at the relay.

The kind node takes the proxy when the cluster is made, so changing it later
means `down.sh` and `up.sh` again. A rerun brings everything else up to the
setting as it stands.

The cell keeps its pods from kind's own ranges (10.96.0.0/12 and
10.244.0.0/16). Where `AFK_PROXY` names an address inside them, `up.sh`
lets the cell reach that one address and keeps the rest of the range
denied. A name that resolves inside them is still denied: give the address.

### On a network that re-signs TLS with no proxy to name

Some company networks intercept TLS transparently: an agent on the laptop,
such as Zscaler's, re-signs every connection with the company's CA, and
there is no proxy address to give. Docker's VM goes out through your Mac's
network, so it meets the same certificates. Set `AFK_CA_BUNDLE` alone, to a
file of the company CA's PEM certificates (your IT team can give it to you, or
you can export it from Keychain Access, where the agent installed it), and leave
`AFK_PROXY` and `AFK_NO_PROXY` empty:

```sh
AFK_CA_BUNDLE=~/corp-ca.pem deploy/local/up.sh
```

Nothing is chained through a proxy then. Everything listed above goes
straight out and trusts the CA beside the public ones: the image builds and
their images, the kind node, afk's server, the cell's egress gateway and
every session's, check's and toolchain build's pod, the cell's Zot and
BuildKit, and your terminal's pods. Where the CA changes, run `up.sh` again with the new file.

### Its time zone

The board's days and weeks start at London's midnight unless you name
another time zone: set `AFK_TIME_ZONE` to an IANA name, such as
`Europe/Paris`, in `deploy/local/hub/hub.env` or in the shell, and rerun
`up.sh`. It becomes the hub chart's `timeZone`. `up.sh` refuses a name that
isn't a time zone before it changes anything.

### A sample made before its secrets moved into OpenBao

A sample made before AFK-10249 ran as a fixture board: its server kept its
own secrets as files on its disk, afk-home, and its sessions' names began
`dev-2350/`. The first `up.sh` after that change makes it the real board.
At the server's first boot as the real board, it moves every secret it held
in a file into OpenBao and points whatever named the file at OpenBao
instead.

- **An export comes first.** Where the sample's nightly export is set up
  (*Backups, and restoring*), `up.sh` exports into the backups folder before
  the move, as `afk-local-before-openbao-<stamp>.afkmove`. Where it isn't,
  `up.sh` upgrades everything else, keeps the hub a fixture board, and ends
  saying so. Set the export up (*Backups, and restoring*), then run `up.sh`
  once more. To move without an export, run
  `AFK_LOCAL_MOVE_WITHOUT_EXPORT=1 deploy/local/up.sh`.
- **The files stay** until you delete them, since deleting them is yours to
  do. Once the move has ended, `up.sh` lists each file on afk-home whose
  secret OpenBao now holds, and the command that deletes them:
  `kubectl --context kind-afk-local -n afk exec deploy/afk-hub -c afk -- rm -f <the files>`.
  Check that every model account still passes Check in Settings › Model
  accounts first. Nothing reads the files once the move is done. A secret
  that couldn't be moved is listed apart and stays in its file, still read
  from there. The server's log says why (`openbao-boot`).
- **Names lose `dev-2350/`.** A session running across the change, and a
  message stored before it, still reach whoever they name. The address of
  a Kubernetes delivery target's `${host}` moves from
  `<environment>.dev-2350-<product>.localhost` to
  `<environment>.<product>.localhost` at its next delivery.

### On a network whose DNS answers with its way out

Some networks answer every outside name with the private address of their
egress appliance, which may sit inside kind's own ranges (10.96.0.0/12 and
10.244.0.0/16), the ranges the cell keeps its pods from. Its Zot, its
gateway and its BuildKit then reach nothing. Set `AFK_LOCAL_EGRESS` to
that one IPv4 address, and `up.sh` lets the cell reach it, keeping the
rest of the range denied. A person's terminal reaches it too, on 443
alone, and so reaches whatever the appliance forwards:

```sh
AFK_LOCAL_EGRESS=10.100.0.9 deploy/local/up.sh
```

## 2. Trust the CA, and sign in

`up.sh` leaves the CA's certificate at `deploy/local/.state/ca.crt`. Trust
it once:

- **macOS:**

  ```bash
  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain deploy/local/.state/ca.crt
  ```

  Firefox keeps its own store. Import the file there under Settings ›
  Privacy & Security › Certificates.
- **Linux (Debian, Ubuntu):**

  ```bash
  sudo cp deploy/local/.state/ca.crt /usr/local/share/ca-certificates/afk-local.crt && sudo update-ca-certificates
  ```

  Chrome and Firefox keep their own stores on Linux. Import the file into
  each one you use.

Then open **https://afk.localhost:9443** and sign in as `admin@afk.localhost`.
The password was generated at install:

```bash
kubectl --context kind-afk-local -n dex get secret dex-admin -o jsonpath='{.data.password}' | base64 -d; echo
```

You arrive as the hub's Admin, on an empty board.

### From your phone and other devices, over your tailnet

With [Tailscale](https://tailscale.com) on the Mac, the sample can answer
on the Mac's tailnet name, so your phone and your other machines in the
tailnet reach it too (AFK-8589). Tailscale Serve puts it there with a
certificate Tailscale issues and renews, so no device needs the sample's CA:

- the board at `https://<name>`, where `<name>` is the Mac's, such as
  `mac.tail1234.ts.net`;
- designs at `https://<name>:8443`;
- sign-in at `https://<name>:5556`, which is Dex's page.

Machines, joins and the Zots stay on `*.afk.localhost` inside the cluster,
and kind's two ports stay on the Mac's 127.0.0.1, which only Serve's hop
reaches.

**What the tailnet must allow.** In Tailscale's admin console, on the DNS
page (https://login.tailscale.com/admin/dns), turn on **MagicDNS** and
**HTTPS Certificates**. Turning on HTTPS Certificates publishes the Mac's
tailnet name in the public Certificate Transparency logs, as any Let's
Encrypt certificate does. `up.sh` stops before it changes anything where
Tailscale isn't running or signed in, the tailnet issues no certificates,
or Funnel is on for the Mac's name. It only ever runs `tailscale serve`,
never `tailscale funnel`, so the sample never reaches the internet.

**Turning it on**, on a new sample or one you already have:

```bash
AFK_LOCAL_TAILNET=1 deploy/local/up.sh
```

A sample you already have keeps its board, its repos and its sessions. You
sign in as the same `admin@afk.localhost` at either address: Dex keeps its
issuer, and afk knows a person by the issuer and the subject together.
Serve takes ports 443, 8443 and 5556 of the Mac's name, and replaces
whatever else Serve did on those three.

**On the Mac running the sample**, keep using `https://afk.localhost:9443`.
Tailnet mode adds the tailnet name rather than replacing it (AFK-8628),
because some Macs can't reach their own tailnet address: endpoint security
such as CrowdStrike Falcon can reset the Mac's traffic to it. Each address
has its own sign-in, so signing out at one leaves the other signed in.

**Who it exposes the sample to.** Anyone in your tailnet whose access
rules reach the Mac on those ports reaches the sign-in page. Only Dex lets
them in, as one of its users, with that user's password. Serve also sends
each request's tailnet login in `Tailscale-User-*` headers, and on a hub
afk ignores those: the ID token from the door's sign-in is the only thing
that says who someone is.

**A terminal only while you're alone on it.** The sample's one node is
both the hub's and the cell's, so a person's terminal there shares a node
with the code sessions write. That is safe only while the one person whose
terminal it is also owns all that code. So while colleagues are on the
sample, it has no terminal of anyone's own (*Colleagues, each as
themselves*, below), as ADR 0083 rules.

**On an iPhone**, notifications reach afk only once you've added it to the
Home Screen. Open `https://<name>` in Safari, press Share, then **Add to
Home Screen**. Open afk from its new icon and sign in. Then press More,
press the row with your name, and turn on **Notifications on this phone**.
In another device's browser, open the same address and sign in. On a desk,
**Notifications on this device** is in the menu at the foot of the sidebar.

**Switching back.** Run `deploy/local/up.sh` without the setting. It takes
Serve's settings off, and the sample answers at `https://afk.localhost:9443`
alone, keeping everything. `stop.sh` and
`down.sh` take Serve's settings off too, and `up.sh --start` puts them back
on a sample served on the tailnet. To take them off by hand, run
`tailscale serve --https=443 off`, `tailscale serve --https=8443 off` and
`tailscale serve --https=5556 off`.

### Colleagues, each as themselves

Colleagues can sign in to the sample as themselves, each with a Dex user of
their own beside the Admin (AFK-13408). They reach it from their own
tailnets, through Tailscale's node sharing, so the sample must be on the
tailnet first (above).

**Naming them.** Run `up.sh` with their emails, separated by commas or spaces:

```bash
AFK_LOCAL_TAILNET=1 AFK_LOCAL_PEOPLE="ada@acme.example grace@globex.example" deploy/local/up.sh
```

- `up.sh` keeps the list in `deploy/local/.state/people`, never in the
  repo. Like `AFK_LOCAL_BACKUPS`, a run without the setting keeps the list
  as it was, and so does `up.sh --start`.
- A new list replaces the old one, so name everyone each time you change it.
- `AFK_LOCAL_PEOPLE=none` empties the list.
- `up.sh` refuses something that isn't an email, and `admin@afk.localhost`,
  before it changes anything.

**Their passwords.** Each colleague's password is generated at the run that
first names them, and kept while they stay on the list. Dex's config holds
only its hash. `up.sh` never prints a password. At the end of each run it
prints, for each colleague, the command that reads theirs:

```bash
kubectl --context kind-afk-local -n dex get secret dex-person-<id> -o jsonpath='{.data.password}' | base64 -d; echo
```

Send each colleague their password yourself. They sign in with their email
at `https://<name>`.

**Sharing the Mac.** In Tailscale's admin console, on the Machines page,
share the Mac with each colleague by their email (**Share…** on the Mac's
row). They accept the invitation in their own tailnet. Your tailnet's access
rules then decide what they reach. A shared-in user is
`autogroup:shared`, and the policy should let them reach the sample's
three ports on the Mac and nothing else. With the Mac named in `hosts`:

```json
"hosts": { "afk-mac": "100.x.y.z" },
"acls": [
  { "action": "accept", "src": ["autogroup:shared"], "dst": ["afk-mac:443,8443,5556"] }
]
```

Replace `100.x.y.z` with the Mac's tailnet address. Check that no wider
rule also matches them, such as the default `"src": ["*"], "dst": ["*:*"]`.

**Their roles.** A colleague arrives with no role, on a page that says so.
As the Admin, grant each one their roles on **People**.

**No terminal while they're here.** While the list names anyone, `up.sh`
installs the hub with no terminal of anyone's own. It deletes any shell pod
left in `afk-shells`, and the drawer says *This hub has no terminal of
yours.* A session's own terminal, behind **+** on its page, still opens.
The reason: the sample's one node is both the hub's and the cell's, so a
session someone else steers that escaped its container would reach the
sign-ins in your terminal (ADR 0083). The first run after the list is
emptied puts the terminal back.

**Taking someone off.** Run `up.sh` with the list without them. Remove
their roles on People first: that takes effect at once, while `up.sh` only
stops their next sign-in. Their Dex user and the Secret holding their
password go with that run.

**Resetting a password.** Dex has no page for changing one. Run `up.sh`
once with the colleague taken off the list and once with them back on. That
run generates a new password, and `up.sh` prints the command that reads it.
They keep their place in afk, since Dex knows them by their email.

## 3. Add a model account

In **Settings › Model accounts**, press **+ Account**. Name it, pick its
provider, and paste the credential:

- **Anthropic API key:** a key from console.anthropic.com.
- **Claude subscription:** the token `claude setup-token` prints, run in your
  own terminal while signed in to your own account.

The hub keeps the credential in OpenBao, readable by afk's server alone.
When a session starts, the server writes a copy into OpenBao for the cell's
egress gateway, and the session's pod is given a token of its own
that only the gateway exchanges for the real one.

Then, in the client's **Settings › Model accounts**, pick the account you
added. A fresh board also lists an account called **Default**, which
nobody holds until you add its token; leave it, or delete it from its `…`
menu.

## 4. A product, and a Do

1. **The cell.** In the client's **Settings › Cell**, pick **Local cell**.
   The cell makes the client's namespaces, and from then on runs its
   sessions. It started paused, though, at its first hello: nothing starts
   in it, explorations included, until its fence is probed, and
   **Settings › Cells** says so on its row. Once the client is assigned,
   probe it from your afk checkout:

   ```bash
   deploy/cell/check.sh deploy/local/cells/local routes
   ```

   When it ends in ✓, press **Resume** on the cell's row in
   **Settings › Cells**. `routes` refuses while the cell serves no client,
   so assign the client first.
2. **A product.** On the client's Overview (the client is called
   **Personal**), press **New product…** and give it a name and a sentence
   of goals. Creating it makes a repo of the same name on the hub's own git
   remote, with an empty first commit on its main. Its work lands through
   afk's lander. No GitHub App or git of record is involved.
3. **A todo.** On a board, sessions file todos, not people. On the
   product's **Explorations** page, start an exploration and ask it to file
   one, for example: "File a todo to add a README saying what this repo is
   for." It files the todo on the product's list. When it has, press **End**
   on the exploration, so its pod gives its room back to the cell.
4. **The Do.** Open the todo (the product's **Todos** page) and press
   **Place**. That puts it in your order, and the line starts a Do on it as
   soon as the cell has room. The Do runs in a pod in the cell:

   ```bash
   kubectl --context kind-afk-local get pods -A -l afk.dev-squad.com/job=do
   ```

   A question it has for you waits in the **Inbox**. When it lands, the
   todo closes, and its commit is on the repo's main on the hub's remote:

   ```bash
   kubectl --context kind-afk-local -n afk exec deploy/afk-hub -c afk -- \
     git -C /data/afk/git/<product>/<repo>.git log --oneline main
   ```

## Your terminal

The board has a terminal, as a hub does: **Terminal** on the rail, or on a
phone in the page's header. It opens a shell in a pod of your own in the
cluster (namespace `afk-shells`), made when you first open it, with git,
az, gh, kubectl, helm, Terraform, the OpenBao CLI, python3 and node. A
command card a session sends you can run there.

- **It holds only what you sign into there,** in a home kept in memory, with
  device-code sign-ins such as `az login --use-device-code` and
  `gh auth login`. No credential of afk's is in it.
- **It ends after an hour idle,** with no byte in or out of any of its tabs,
  and your sign-ins go with it.
- **It reaches the internet, and nothing of the sample's:** not the kind
  cluster, not your Mac, not the hub, its Postgres, OpenBao or the cell.
  A repo's tab opens a checkout of its main, which afk brings in for you.
  Behind a company's proxy (*Behind a company's proxy*, above) it reaches
  the internet through that proxy alone, and trusts `AFK_CA_BUNDLE`'s CA, so
  it reaches whatever the proxy forwards.

While colleagues are on the sample, there is no terminal of your own at all
(*Colleagues, each as themselves*, above).

**A sign-in made there is within reach of the sample's sessions.** On a
hosted hub a person's terminal runs on the hub's own node, apart from the
cell's pool where sessions run. The sample has one node, so your terminal
runs beside your sessions' pods, on the same kernel. A session that escaped
its pod could already reach OpenBao, Postgres and the hub's keys there; it
could reach a cloud or GitHub sign-in in your terminal too. Sign in there
only to what you would trust the sample's sessions with, and sign out (or
let it idle out) when you're done.

## Adding a git of record later

Products' repos stay on the hub until you give them a git of record. afk
pushes main there after every landing.

- **On GitHub**, the hub needs afk's GitHub App, made at **Settings › All
  clients › Apps and integrations**:
  1. *Create on GitHub* makes the App.
  2. Install it on the owner of each repo afk will import, with access to
     that repo, from the client's **Settings › Connections** (*+ Connection ›
     GitHub › afk's GitHub App*), or install it from Apps and integrations and
     give the installation to the client there. afk can't import a repo
     until then.
  3. Add the repo to its product.
  4. *Land through it*, under the installation on the client's Connections,
     moves the repo's landings onto the App.
- **Anywhere else** (GitLab, Bitbucket, Azure DevOps, CodeCommit, Forgejo, or
  GitHub without the App), add a git connection at the client's **Settings ›
  Connections**, under *+ Connection › Another git host*: a token over HTTPS,
  or a deploy key over SSH. Over SSH, Check shows the host's key, and you
  confirm it there before anything is fetched or pushed. Then, at the
  product's **Settings › Connections**, *+ Use a connection* picks the repos
  that land through it. A repo added to the product by a URL a land or import
  use names is cloned through the connection.

Protect main on the host, so that only afk's identity updates it. What to set
on each common host is in [INSTALL.md](INSTALL.md), under *A git of record*.
A local sample is a poor home for a credential that can push your main; a hub
is a better one.

## Backups, and restoring

The sample can export itself every night: everything it owns, in one
encrypted, signed archive, into a folder on your machine's own disk, outside
Docker's VM. It keeps the last seven. [INSTALL.md](INSTALL.md)'s *Moving an
installation* says what an archive holds, and how its keys work.

**Turn it on with one switch:**

```bash
AFK_LOCAL_BACKUPS=1 deploy/local/up.sh
```

- `1` writes to `~/afk-local-backups`. A folder in place of `1`, such as
  `AFK_LOCAL_BACKUPS=~/Dropbox/afk-backups`, writes there instead. kind
  mounts the folder only when it makes the cluster, so a folder named later
  takes effect only on a new cluster, and up.sh names the folder archives
  really go to.
- up.sh makes the archive's two keys itself, using the OpenBao recovery keys
  in `deploy/local/.state/openbao-init.txt`, and prints **the archive key's
  private half and the signing key's public half once**. Put both in your
  password manager straight away, as "afk local archive key" and "afk local
  signing key". up.sh keeps no copy of the private half anywhere, and
  without it no archive can be opened. Then clear the terminal's scrollback
  (Cmd-K in macOS Terminal), which the terminal may keep on disk. Because it
  prints the private half, the run that makes the keys refuses to go on
  unless its output is a terminal, so never pipe it or write it to a log.
  up.sh keeps the two public halves in `deploy/local/.state/backups.env`.
- The export runs at 03:00 each night (`AFK_EXPORT_SCHEDULE` takes another
  cron line). A Mac asleep at that hour misses that night's.
- **The switch stays on until you turn it off.** A later `up.sh` or
  `up.sh --start`, with or without the variable, keeps the export as it is
  and makes no new keys. `AFK_LOCAL_BACKUPS=0 deploy/local/up.sh` turns it
  off and says so; it keeps the keys, so `AFK_LOCAL_BACKUPS=1` turns it on
  again with them and prints nothing new.
- If no archive has been written for 36 hours, the board's Admins get an
  item in their Inbox naming the export and its last success.
- **The seven kept archives take about seven times one archive's room,
  and one archive grows as the board does.** It holds the store's dump and
  the home volume, gzipped. Most of it is the CLI transcripts of the
  sample's sessions, which are kept until the record's retention (Settings)
  ages them out, and the store's record of those same sessions. A sample
  whose sessions had run for two weeks, read on 10 Dec 2026, held a
  667 MiB dump and about 1.8 GiB to archive on its home volume, 1.5 GiB of
  it transcripts, which gzip takes to about a third: an archive of about
  1.4 GB, and seven of them about 10 GB. Each busy day of sessions added
  roughly 100 to 150 MB to the next archive. An upgrade's own export before
  it moves (`before-afk-<commit>.afkmove`) is kept beside them until you
  delete it. `du -sh ~/afk-local-backups` reads yours.
- **An archive on the same machine survives losing the sample, not the
  machine.** To keep a copy elsewhere, name a folder that a sync client
  copies off the machine.
- Docker's VM must share the folder writably. Docker Desktop and Colima
  share your home directory by default. A Colima profile whose own `mounts:`
  list leaves it out needs it added, writable. up.sh makes the folder
  writable by your own group (mode 770), has the export join that group as
  the VM sees it, and checks that the export can write there, saying so
  where it can't.

A sample made before the backups folder has no mount for it. On such a
sample the switch still makes the keys, but schedules nothing: only
`export.sh` exports, by hand. up.sh prints how to remake the cluster with a
mount, through an export and an import that keep everything:

```bash
deploy/hub/export.sh deploy/local/hub --out ~/afk-local-backups/remake.afkmove
mkdir -p ~/afk-local-keep && (cd deploy/local/.state && cp openbao-init.txt backups.env ~/afk-local-keep/)
deploy/local/down.sh
deploy/local/up.sh
deploy/hub/import.sh deploy/local/hub ~/afk-local-backups/remake.afkmove
cp ~/afk-local-keep/* deploy/local/.state/ && rm -f deploy/local/.state/openbao-cells.done deploy/local/.state/openbao-board.done
deploy/local/up.sh
```

The nightly export then runs with the same keys.

**Keys you made by hand still work.** Where `deploy/local/hub/hub.env`
names both public halves, as `AFK_EXPORT_ARCHIVE_KEY` and
`AFK_EXPORT_SIGNING_KEY` from `deploy/hub/export.sh deploy/local/hub
--new-keys`, up.sh uses them, and the switch makes no others.
`AFK_LOCAL_BACKUPS=0` turns that export off too.

To export now, rather than wait for the night:

```bash
deploy/hub/export.sh deploy/local/hub --out ~/afk-local-backups/now.afkmove
```

**Restoring is an import into a fresh sample.** Keep the old sample's
`deploy/local/.state/openbao-init.txt` and `deploy/local/.state/backups.env`
first, since down.sh deletes them. Its OpenBao recovery keys and its signing
key come back with the archive. Then:

```bash
deploy/local/down.sh
deploy/local/up.sh
deploy/hub/import.sh deploy/local/hub ~/afk-local-backups/local-<stamp>.afkmove
```

The import asks for the archive key's private half and the signing key's
public half, from your password manager. It also asks for two of the fresh
sample's recovery keys, which are in the new `.state/openbao-init.txt`.
Then:

- put the old `openbao-init.txt` and `backups.env` back in
  `deploy/local/.state`;
- delete `deploy/local/.state/openbao-cells.done` and
  `deploy/local/.state/openbao-board.done`;
- run `deploy/local/up.sh` again, which sets OpenBao up for the board and for
  cells with the old keys, and turns the nightly export on with the old keys
  where the old sample's was on.

INSTALL.md's *Moving an installation* has the rest: re-joining the cell,
linking people, and reviving rested sessions.

## Stopping and starting

The sample keeps everything it holds across a stop: the board, the repos on
the hub's remote, the sessions' disks, Postgres, OpenBao and the Zots all
live on volumes inside the kind node, and OpenBao unseals itself from its
static seal when it starts. Dex keeps its signing keys on a volume too, so
a browser stays signed in across a stop. A sample made before Dex kept them
makes new keys once, on the first `up.sh` that brings this in: a browser
signed in before that then shows `Jwks doesn't have key to match kid or alg
from Jwt` until you open `/oauth2/logout` on the board's address, which signs
you out, and sign in again. A board added to an iPhone's Home Screen keeps
its own cookies and has no address bar: delete it from the Home Screen and
add it again.

- **To stop it**, run `deploy/local/stop.sh`. It stops the kind node and the
  image builder, and keeps every volume, image and `deploy/local/.state`.
  A sample on your tailnet comes off it until it starts again.
  On macOS the Colima profile keeps running: to give its memory back, stop
  it too with `colima stop -p afk-local`.
- **To start it again**, start the profile if you stopped it
  (`colima start -p afk-local --activate=false`), then run
  `deploy/local/up.sh --start`. It starts the node if it isn't running and
  waits until OpenBao has unsealed and Postgres, the board and the cell are
  back. It builds nothing and upgrades nothing, so the sample comes back
  exactly as it ran, on your tailnet too where `up.sh` put it there. After
  a login it waits up to a minute for Tailscale to come up. Plain `up.sh` starts it too, and also upgrades it to
  your checkout's HEAD.
- **When the machine restarts**, the sample stops with Docker. Run
  `up.sh --start` once Docker is back, or let the login agent below run it:
  it starts the node whether or not Docker already has, and checks that the
  rest came back.
- **When the kind cluster is gone** and `deploy/local/.state` is still
  there (a reset of Docker, `kind delete cluster`), the CA's key and
  OpenBao went with the cluster, and the sample can't come back from what
  `.state` holds: `up.sh` stops before it installs anything and says so.
  Run `deploy/local/down.sh`, then `up.sh`, and trust the new
  `deploy/local/.state/ca.crt`, as in step 2. To keep the nightly export's
  keys, copy `.state/backups.env` out first, and back into a new
  `deploy/local/.state` before `up.sh`.
- **When the board's server keeps restarting** inside its pod, the board
  answers 503 while each restart runs, and its Inbox tells its Admins, with
  a push: how many restarts the last hour held, what the ended server last
  wrote of its memory, and how to read each container's last exit code
  (139 a segfault, 137 a kill at the memory limit). It leaves an hour after
  the last restart. An upgrade's new pod counts as none.

### Starting it at login, on macOS

A launchd agent can start the profile when you log in, then run
`up.sh --start`. Save this as
`~/Library/LaunchAgents/local.afk-sample.plist`, with `/path/to/afk` your
clone's path, and `/opt/homebrew/bin` where `brew` installs on your Mac
(`/usr/local/bin` on Intel):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.afk-sample</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string><string>-c</string>
    <string>colima start -p afk-local --activate=false &amp;&amp; exec /path/to/afk/deploy/local/up.sh --start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>DOCKER_CONTEXT</key><string>colima-afk-local</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/tmp/afk-sample.log</string>
  <key>StandardErrorPath</key><string>/tmp/afk-sample.log</string>
</dict>
</plist>
```

Then load it once with
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.afk-sample.plist`,
which also runs it now. It runs once per login and isn't restarted; its
output is in `/tmp/afk-sample.log`. To stop starting the sample at login,
`launchctl bootout gui/$(id -u)/local.afk-sample` and delete the file.

### The CA's year

The sample's CA lasts 365 days. Once it has 30 days or fewer left, `up.sh`
and `up.sh --start` sign it again for another year, with the same key and
the same name, and say so when they finish. The board's certificates carry
on working, but your browser trusts the certificate itself, so trust the
new `deploy/local/.state/ca.crt` again, as in step 2. To renew it sooner,
run either with `AFK_LOCAL_CA_RENEW_DAYS=365`.

## Its disk

Everything the sample keeps shares one disk: Docker's, which on macOS is the
Colima profile's data disk (`--disk`). On it are:

- **the claims**: the board's Postgres, the hub's remote, OpenBao, the two
  Zots, BuildKit's and each session's disk. Each asks for a size, but none
  is held to it, so they all share whatever room is left. A session's disk
  goes once its session can't come back. `kubectl --context kind-afk-local
  get pvc -A` lists them.
- **the node's images**: each upgrade's hub, runner and shell images, and
  each toolchain a session ran. kind leaves the kubelet's image garbage
  collection off, so the node frees none by itself. Each `up.sh` that
  upgrades the sample removes the ones no container uses that came from the
  sample's two Zots, and keeps kind's own. It removes them one at a time.
  Where it can't remove one, because a pod started on it or the node took
  too long, it says how many it kept and carries on, and the next `up.sh`
  tries them again. A pod that asks for one again pulls it
  from its Zot.
- **the VM's swap**: the file behind it on the volume `afk-local-swap`,
  half the memory Docker reports unless `AFK_LOCAL_SWAP_GIB` names another
  size (*The cluster*, in step 1).
- **the image builder's cache**: each `up.sh` keeps it to 20 GiB, dropping
  what was used longest ago. `AFK_LOCAL_BUILD_CACHE_GIB` sets another cap.
  `docker buildx du --builder afk-local` reads it, and `docker buildx prune
  --builder afk-local --all --force` empties it, so the next `up.sh` builds
  from cold.

On your Mac, outside the VM, `deploy/local/.state/images` keeps the last
commit's image builds alone, about 1.3 GiB, or the last release it pulled,
about 2.4 GiB.

Once the disk is 85% full, the board's Inbox tells its Admins, with a push,
and says which of these to look at. The item leaves once the disk is under
85% again.

**To grow a Colima profile's disk**, without losing anything on it:

```bash
deploy/local/stop.sh
colima stop -p afk-local
colima start -p afk-local --activate=false --disk 200
deploy/local/up.sh --start
```

`--disk` is the new size in GiB. Colima grows the disk as it starts, and the
sample comes back as it ran. A disk can grow, but never shrink: giving it a
smaller size changes nothing, and the only way to a smaller one is
`down.sh`, a new profile and a restore from a backup.

## Teardown

```bash
deploy/local/down.sh
```

It deletes the kind cluster and every volume in it, but not the backups
folder, whose archives are yours to keep or delete. It removes the BuildKit
container and its cache, the images the cluster and the builder pulled,
Tailscale Serve's settings for the sample, the swap `up.sh` gave Docker's
VM with its volume, and `deploy/local/.state`. It can't reach two things, which are yours to remove:

- **The CA you trusted.**
  - On macOS: `sudo security delete-certificate -c "afk local sample CA" /Library/Keychains/System.keychain`.
  - On Linux: `sudo rm /usr/local/share/ca-certificates/afk-local.crt && sudo update-ca-certificates --fresh`.
  - In a browser's own store, delete "afk local sample CA" there.
- **The Colima profile**, if you made one. Unset `DOCKER_CONTEXT` first,
  then delete the profile and its data disk, which Colima otherwise keeps:

  ```bash
  unset DOCKER_CONTEXT
  colima delete -p afk-local --data --force
  docker context ls     # the current one (*) should be the one you had before
  ```

  Deleting a profile can leave Docker's current context at `default`. If
  it does, switch back with `docker context use <the one you had>`.

## The version matrix

`deploy/local/matrix.sh <kind node image> [profile]` brings the sample up
from nothing on that node image, makes the board's default account the
scripted CLI, and runs a pressure proof: scripted Dos, one at a time, each
growing past its 4.5 GiB request (a little, to past the node's eviction
point, to its whole limit, and, where the cell reports throttling, a little
past `memory.high`). It records what the cell reported its cluster can do
and what came of each Do in `deploy/local/.matrix`, which `down.sh` leaves.
It takes the sample down first, so run it only where the sample is yours
to lose. afk runs it in a kind copy (AFK-6948) whenever the code that reads
the cluster or moves a session changes; *Cells* keeps its last results.

On 26 Nov 2026, at 16 GiB and 6 CPUs, with kind 0.33 (AFK-6901):

| Kubernetes | What the cell reported | What came of the Dos |
|---|---|---|
| 1.34.11 | resize in place, no swap, no throttling | No session ran: 1.34 serves no image volumes by default, which a session's pod takes afk's runner from, and no MutatingAdmissionPolicy, for which the cell's agent's webhook stands in. |
| 1.36.4 | resize in place, no swap, no throttling | Past its request, a Do's resize was deferred, since the sample's own parts leave a 16 GiB node no room for it. Past the eviction point it was evicted, and at its limit OOM-killed; each was moved, back asking the node's whole 15.9 GiB. |
| 1.37.0 | resize in place, no swap, throttling | Past `memory.high` each Do stalled at 76 to 79% full memory pressure, and afk moved it after 10 minutes, back asking 11.8 GiB. One that grew only a little past its request held, its resize deferred. |

On a 16 GiB VM, a Do moved for memory asks more than the node can give
beside the sample's own parts, so it waits for room until the VM is
larger.

## What it was proven on

On 19 Oct 2026, from a clean clone of afk at `800320e`, on a MacBook Pro with
Apple silicon (arm64, 18 cores, 48 GiB) running macOS, in a Colima 0.10 profile
of its own (6 CPUs, 16 GiB, 100 GiB), with kind 0.33 and Kubernetes 1.36.4:

- **Time:** 10 minutes 41 seconds from `colima start` to a joined cell, about
  6 of them building the images; a rerun on a new commit, about 3 minutes.
- **Memory:** the VM used 5.3 GiB at its peak, sampled every 15 seconds
  through the install and a Do.
- **Disk:** 30 GiB inside the VM (the node's images and volumes, and
  BuildKit's cache), 32 GiB of disk image on the Mac, and 1.3 GiB of image
  builds in `deploy/local/.state`.
- **The journey:** signed in as the bundled user, added an Anthropic API key,
  put the client on the Local cell, made a product, had an exploration file a
  todo ($0.13), and placed it. The Do ran in a pod in the cell, with no key in
  any of its processes or files, its requests going out through the cell's
  gateway, and landed its commit on the hub's main through the lander, 5
  minutes after it was placed.
- **Teardown** left no cluster, profile, data disk, Docker context, kube
  context or image.

The proof's browser was a headless one told to accept the sample's
certificates, so trusting the CA (step 2) wasn't exercised there; `curl
--cacert` checked the chain, and that it signs nothing outside
`afk.localhost`.
