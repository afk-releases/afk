# The laptop kit: break glass from a laptop

Claude Code on an Admin's own laptop, with what it needs to know of how afk is
supposed to look, for when afk's own routes can't act: no session starts in a
cell, or the hub's server or its door is down (AFK-4412). It needs nothing of
afk to run: not the hub's server, the store's API, OpenBao, a cell or afk's git
remote. Everything it does is the Admin's own sign-in (their cloud login and
kubectl), and every write is their yes at the prompt.

This is afk's half, which names no installation. An installation's own repo
holds the other half in its `breakglass/` directory: a `CLAUDE.md` that loads
this file, `.claude/` as relative links into this directory, its map
(`map.env`) and its runbook. Opened there, after the installation's `./afk.sh`
has put afk at the commit it pins into `./afk`, Claude Code takes:

| In the installation's `breakglass/.claude/` | Links to |
|---|---|
| `kit` | `../../afk/deploy/breakglass` (this directory) |
| `settings.json` | `kit/settings.json`: the reads that run without asking, the refusals, the hook |
| `commands` | `kit/commands`: `/triage` and `/write-up` |

## The rules it keeps

From the Security standard's break-glass bullet (AFK-4390) and the Ops policy's
laptop-kit line (AFK-4418):

- **When.** Only where afk's own routes can't act. Anything a session, a
  delivery or a placed command can do goes that way instead.
- **Who.** An Admin, on their own machine, as their own sign-in, on an account
  in the Claude organisation of the installation's operator. No afk session
  runs it against a real installation; one proves it only on a test copy.
- **Reads.** What triage needs: nodes, pods, quotas, events and Sandboxes, and
  the store's fixed queries of ids, states, counts and times. Another client's
  cell only while the map cites that client's written agreement. On a cell
  that serves several clients, only nodes, the cell's own namespace less other
  clients' pods, and the namespaces of the operator's own clients and of
  clients whose agreement the map cites (AFK-11320).
- **Writes.** Each one asks. The hook (`hooks/guard.py`) and the settings refuse
  outright: deleting a namespace, a volume claim, a resource definition (CRD)
  or data; `helm uninstall`; any Terraform apply or destroy; a restore; scaling
  a store to zero; any write to afk-pg or OpenBao; `kubectl exec`, `attach`,
  `cp` or `debug`; reading a Secret's values. Deleting or restoring over production stays the Admin's own
  command, outside the kit.
- **Drift.** A write to anything a delivery target owns is drift from what was
  delivered. `/write-up` lists each, and the incident todo closes only once
  each is landed in the installation's repo or undone.
- **Record.** The write-up and the transcript go on the incident todo once afk
  is back, with the runbook entry.

## How a hub and its cells fit together

Each line points at afk's own documents, in `../../docs/store/architecture/` at
the commit the installation pins, so they describe the afk that runs.

- **The hub** runs in namespace `afk` of its cluster: afk's server (Deployment
  `afk-hub`), the door in front of it (Envoy Gateway, Gateway `afk-hub`), the
  store (CloudNativePG cluster `afk-pg`, read-write at Service `afk-pg-rw` and
  read-only at `afk-pg-ro`), and the hub's Zot. OpenBao runs beside it in
  namespace `openbao` and unseals itself. The door answers `GET /api/version`
  with the commit the server runs, with no sign-in.
  *cells/an-installations-own-cells-how-it-stands-and-known-limits.md,
  the-postgres-store.md, openbao.md, monitoring-afk.md.*
- **A cell** is the chart `afk-cell` in namespace `afk-cell-<name>`, labelled
  `afk.dev-squad.com/cell=<name>`. Its agent (`afk-cell-agent`) is its one link
  to the hub: it polls the hub's machines host, and the store keeps when it last
  did (`cells.last_seen_at`). The hub can't reach into a cell, so a cell with a
  dead agent hears nothing. *cells/what-a-cell-is-made-of.md.*
- **Each client a cell serves** has namespaces the agent makes, each labelled
  with the cell: `<cell>-<client>` for workloads, `-delivery`, `-checks`,
  `-builds` and `-sessions`. Each has a ResourceQuota the agent applies again on
  every poll, so a quota patched by hand doesn't hold: it changes by the cell's
  values and a delivery of its fence. *cells/joining-clients-secrets-and-the-fence.md,
  cells/self-upgrade-images-deliveries-and-a-landers-check.md.*
- **A session** runs in a Sandbox (`sandboxes.agents.x-k8s.io`) in its client's
  sessions namespace, labelled `afk.dev-squad.com/session=<id>`. The hub admits
  each start against the cell's room, asks the agent to make its Sandbox, and
  waits for its runner to say hello. When the session ends the hub orders the
  Sandbox `Suspended`, which keeps its disk and frees its quota; the agent never
  sets one back to Running. A Sandbox held Running for an ended session holds
  quota that new starts need. *cells/admission-and-a-sandboxed-cell.md,
  cells/sessions-toolchains-and-warm-pools.md, sessions/session-lifecycle.md.*
- **The store's record of starts.** Each start whose pod the cell made writes a
  `cell_start` event, and a session that fails writes an `error` event. A Do's
  last failed start is on its todo (`start_failed_at`). The hub's own watch of
  starts by cell (AFK-4410) lives in its leader and raises an Inbox alert;
  triage reads the store instead, since it runs with the server down.
- **What changes by delivery.** A hub's values, a cell's fence and values, and
  the Terraform roots change only by their delivery targets. A hand fix to any
  of them is put back by the next delivery unless it is landed too.
  *releasing-afk.md.*

## Triage

`triage.py`, standard library only, so a Mac's stock `python3` runs it beside
`kubectl` and `psql`. From the installation's `breakglass/`:

- `python3 .claude/kit/triage.py` is the sweep: nodes, pods not Ready, quotas,
  the last hour's Warning events and Sandboxes in the hub and each cell it may
  read; afk-pg's state, OpenBao's seal status (`sys/seal-status`, which needs no
  token) and the door's version; then the store.
- `python3 .claude/kit/triage.py map` prints the installation's map as the kit
  reads it: the hub's context and door from `<hub>/hub.env` and its values, and
  each cell whose `cell.env` names that hub, with its context and its values'
  `clientQuota`. `breakglass/map.env` adds only what no values file holds:
  `OWN_CELLS`, the cells that serve the operator's own clients, and an
  `AGREEMENT_<cell>` line, `<document id> <YYYY-MM-DD> <client>`, for each cell
  of another client whose written agreement in its own tree lets the kit read
  it. A cell neither own nor agreed is skipped, and nothing reaches it. Taking
  the line out is how an agreement is withdrawn.
- **A shared cell** (AFK-11320), one serving several clients, is named by
  `CLIENTS_<cell>="<client id> ..."`, the operator's own clients on it, and
  `AGREEMENT_<cell>__<client id, dashes as underscores>="<document id>
  <YYYY-MM-DD> <client>"` for each client whose agreement lets the kit read
  its namespaces there. Triage reads it by client id, the value the cell agent
  writes in each namespace's `afk.dev-squad.com/client` label: nodes, the
  cell's own namespace, and of the namespaces labelled with the cell those of
  an own or agreeing client or with no client label. From the cell's own
  namespace it leaves out each pod labelled with another client, and it counts
  the namespaces it left unread without naming them. At each run it writes
  `breakglass/kit-reads.json` beside the map (ignored by git): for each shared
  cell's context, the namespaces the kit may read (every namespace there but
  other clients', so the hub's own stay readable where it shares the context)
  and the pods in the cell's own namespace it may and may not read, stamped
  with the map's sha256.
- **The hook on a shared cell.** `hooks/guard.py` resolves each kubectl and
  helm command's context (`--context`, or the current context of the
  kubeconfig in effect, read through `kubectl config view -o json` as kubectl
  merges a colon-separated `KUBECONFIG`) and namespace (`-n`, the context's
  own, or `default`), reading flags as kubectl's pflag does (`-nX`, `-Aw`,
  `--namespace=X`, the last of a repeated flag). On a context whose name or
  cluster server is a shared cell's it refuses `-A`, a namespace off the list, writes included,
  `kubectl proxy`, `cluster-info dump`, a raw path it can't place, and, for a
  pod of another client in the cell's own namespace or one made since triage
  read it, its logs, `describe`, `port-forward` and every output form but the
  default, `wide` and `name` listings. It refuses every namespaced read there
  where the file has no entry stamped with the current map, where it can't
  read the kubeconfig, and where `-s`, `--server`, `--token`, `--cluster` or
  `--user` stands beside the command; and a command that sets, exports,
  unsets or sources before a kubectl or helm in it, or fetches a cluster's
  credentials beside one. A default or `wide` listing of the cell's own
  namespace still shows other clients' pod names, on the Security lead's
  ruling (AFK-11256). Changing the current context is refused everywhere.
- `--hub-namespaces a,b` names the hub's namespaces where they aren't `afk`
  and `openbao`, as on a test copy, where the store and OpenBao are read in
  the first.
- `python3 .claude/kit/triage.py sql '<query>'` runs one query of the Admin's
  own, which the hook always asks about first, and refuses where it could write.

The store is read through `kubectl port-forward` to `svc/afk-pg-ro` as
`afk_history`, a fresh forward for each query, since one can end once the
connection through it closes. The role's password is read from Secret `afk-pg-history` into
triage's own process, and reaches psql only through a mode-600 passfile in a
directory of its own, removed at exit, Ctrl-C and SIGTERM included: never argv,
an environment variable or the output. Sessions run read-only
(`default_transaction_read_only`), and the replica writes nothing anyway.
