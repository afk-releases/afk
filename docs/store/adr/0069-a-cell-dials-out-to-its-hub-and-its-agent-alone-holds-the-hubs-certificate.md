<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0069 A cell dials out to its hub, and its agent alone holds the hub's certificate" (d050a9b6-14af-4679-8efd-bb487f927efa); change it there. -->

# 0069 A cell dials out to its hub, and its agent alone holds the hub's certificate

**Status:** accepted, AFK-811 (part H6 of AFK-805's plan), 13–14 Oct 2026. Questions settled with AFK-801 at grilling. How it runs is [Cells](../architecture/cells.md).

## Decision

A cell joins its hub by **dialling out**, and holds **one connection**: its agent. The hub holds no credential for the cell's cluster and never reaches into it.

- **Joining is a trade at the door.** The door's fourth hostname, `join.<hub host>`, has no client certificate and routes `POST /api/cells/join` alone. There, a single-use, hour-long join token buys the cell's first client certificate and its cell token. cert-manager signs the cell's CSR against the hub's machines issuer, with the CN fixed to `afk-cell:<cell id>`. The certificate lasts 48 h, and the agent renews it on the machines hostname with the one it holds.
- **Orders are state.** Every long poll carries the whole list of clients the cell serves, the clients released from it, and the chart its hub names, and the agent reconciles to them. It deletes a client's namespaces only once its hub has released that client. A client neither served nor released is kept as unclaimed, since a board that doesn't know a cell's clients hasn't decided anything (AFK-3154). The only commands are tasks with an answer, a delivery's copy among them.
- **Only the agent holds the certificate.** Whatever else in the cell needs the hub goes through the agent's two forwarders, which pass a fixed list each:
  - Zot's pull side;
  - OpenBao's `jwt-cells` login, and reads of `environment/` and `delivery/`.

  The door routes those same lists on the machines hostname and nothing more: Zot's push side and OpenBao's admin stay unrouted.
- **The hub says which client a secret is for.** OpenBao's `jwt-cells` trusts one key, the hub's. afk's server signs a JWT per cell, client and purpose (`eso` or `delivery`), and only for a client that cell serves. The policies are templated on the `client` claim. Sharing a cell never widens what a client reads.
- **The cell's label is its whole boundary in a shared cluster.** The agent's cluster-wide rights (namespaces, RoleBindings, `bind` on one role) are held by a ValidatingAdmissionPolicy:
  - it writes only into namespaces named and labelled for its cell;
  - it never relabels a namespace;
  - it binds only its cell's client role.

  NetworkPolicies keep a cell's namespaces off the hub's pod, service and node ranges and the metadata endpoint. The door's own pods are the exception, so a cell reaches its hub only through the door, even inside the hub's cluster.
- **A cell runs exactly what its hub names.** The hub names the chart's version and its package's sha256. The agent pulls the chart through its own Zot, refuses any other digest, and upgrades its own release.
- **The fence is a release of its own.** The chart installs twice:
  - `afk-cell-fence` holds the cluster-scoped RBAC and the admission policy, and only a person installs it;
  - `afk-cell` holds everything namespaced, and is the only release the agent upgrades.

  So no self-upgrade can loosen what holds the agent. On 14 Oct the first try, with one release, failed exactly there: Helm patched the policy, and the agent was refused.

## Why

- **Dial out, so no cluster's credential sits in the hub.** A client's cell may be in the client's own account (one client's cell was on OVH until 29 Nov 2026). The plan settled that the hub can't reach in.
- **A join hostname rather than an optional client certificate on machines.** With an optional certificate, afk's code would decide who had one, from a forwarded header. As it is, the door still decides: one listener, one path.
- **State, not a log.** A missed poll, a restarted agent and a moved client all converge on the next answer. Nothing is replayed, so nothing can be replayed twice.
- **The hub signs the client claim.** With OpenBao's Kubernetes auth, the hub would need the cell's API (TokenReview), which it doesn't have. With a key per cell, the cell would say which client it is. With the hub's key, a cell can be given only its own clients.
- **An admission policy, not RBAC alone.** RBAC can't scope `create namespaces`, or a RoleBinding's target, by label. A cell next to production needs both.
- **Its own Zot's retention, not AFK-792's server prune.** The hub can't reach a cell's Zot to prune it by digest.

## Consequences

- **What a cell's token reaches.** A cell's token reaches `/api/cells/agent/*` and nothing else of afk's (`whoIs`). A Mac's token is now held the same way to its own (AFK-1138): `/api/macs/agent/*`, `/api/macs/agent-source`, afk's remote and the side port's `mac-stream` and `mac-forward` channels.
- **Rejoining.** A cell that stays offline for more than 48 h joins again with a new token.
- **Macs join the same way** (AFK-1931). On a hub, a Mac's join code and its CSR buy its token and a 48 h certificate with CN `afk-mac:<id>` from the same issuer, on the same join hostname, and the agent renews it on machines. Its setup script and agent are fetched there first with the live code ([The Mac service](../architecture/mac-service/the-parts-joining-a-mac-the-protocol-and-placement.md), *Joining a Mac*).
- **The user's command.** `deploy/hub/openbao/cells.py` is the user's, with two recovery keys. The hub's OpenBao re-enables its unauthenticated generate-root endpoints for it, as the M5's does. The door never routes them.
- **The copy, and what follows a move.** On a hub, a delivery's copy runs in the client's cell. On a Mac it is unchanged. Moving a client moves its namespaces and secrets, and AFK-814 and AFK-639 hang their redeploy and revive on `onClientMoved`.
- **Platform images.** The platform images are built for arm64 and amd64 in Dev Squad's cell. They reach the hub's Zot through port-forwards with a resumable copier (`deploy/cell/zot-copy.py`) until AFK-638.
