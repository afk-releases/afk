# afk's local sample

A hub and a cell in one [kind](https://kind.sigs.k8s.io) cluster on a laptop,
for trying afk in the shape it runs on Kubernetes (AFK-1427). The guide is
[docs/INSTALL-local.md](../../docs/INSTALL-local.md): what you need, the
commands from an empty machine to a Do landing, stopping and starting, and
teardown. It is for trying afk, not for running it: its TLS is self-signed,
and it is backed up only once `AFK_LOCAL_BACKUPS=1 up.sh` turns on its
nightly export (AFK-2636, AFK-10245).

It is an installation in [`examples/azure`](../../examples/azure/README.md)'s shape,
kept inside afk's tree because it runs the checkout it sits in: its pin is
that checkout's HEAD, so it has no `afk.commit`.

```
up.sh                   brings it up, or upgrades it to HEAD: idempotent
up.sh --start           starts a stopped sample as it ran: what the login agent runs
stop.sh                 stops it, and keeps everything
down.sh                 takes it all away
tailnet.sh              with AFK_LOCAL_TAILNET=1, the sample on the Mac's tailnet
                        name through Tailscale Serve (AFK-8589)
history-roles.py        query_history's roles' settings in afk-pg, which up.sh
                        applies once to a sample made before it served
                        query_history (AFK-10248)
matrix.sh, matrix.py    the version matrix: the sample from nothing on a kind
                        node image, and a pressure proof with scripted Dos
                        (AFK-6901)
replay.sh, replay.py    six Dos and an exploration replayed from real lives,
                        on a sample already up, with how they ran (AFK-2629)
replay-profiles.json    those lives: memory, page cache and CPU every 10 s
images.sh               afk's hub, runner, default toolchain and shell image (a
                        person's terminal), and the cell agent's, built from
                        HEAD, or pulled as afk published them in a checkout of
                        afk-releases/afk (AFK-12421)
images-fetch.py         the pull: a kind copy's images, or a published release,
                        every signature checked (../hub/release_check.py)
published.sh            whether HEAD is a public commit: its Published-from:
                        trailer
kind.yaml               the cluster: one node, 9443 and 5556 on the host's loopback
calico.yaml             its network: Calico in kindnet's place, every image by
                        digest, so every pod is held to its NetworkPolicies (AFK-10529)
hub/hub.env             the hub's context, the issuers and OpenBao values below,
                        the proxy and CA it reaches the internet through, the
                        nightly export's two public halves, and the time zone
hub/values.yaml         the afk-hub chart's values, filled in by up.sh
hub/cluster-issuers.yaml  cert-manager's issuer: the sample's own CA
hub/openbao-values.yaml OpenBao on a static seal
cells/local/            the one cell's cell.env and the afk-cell chart's values,
                        which up.sh sizes to the VM
dex/                    the sign-in: Dex, with static users
.state/                 what up.sh writes (ignored): the CA's certificate,
                        OpenBao's recovery keys, filled-in values, image builds,
                        backups.env, the export switch and its public halves,
                        and people, the colleagues' emails (AFK_LOCAL_PEOPLE)
~/afk-local-backups/    the nightly export's archives (AFK_LOCAL_BACKUPS), outside
                        Docker's VM, mounted into the node at /afk-backups
```

`up.sh` runs afk's own scripts against `hub/` and `cells/local/`, as a hub
on Azure runs them against its installation's directories:
`deploy/cluster-base/install.sh`, `deploy/hub/install.sh`, OpenBao's
`init.py`, `board.py` and `cells.py`, and `deploy/cell/install.sh`. Its hub is
the real board (AFK-10249): its own secrets in OpenBao, its sessions' names
unscoped. Where a hub on Azure
names a subscription, identities, a DNS zone and a Key Vault, `hub.env`
names `AFK_CLUSTER_ISSUERS` and `AFK_OPENBAO_VALUES` instead. The rest is
what a cloud gives a hub and a laptop doesn't: the cluster, a CA, DNS, a
registry the node trusts, and an identity provider.
