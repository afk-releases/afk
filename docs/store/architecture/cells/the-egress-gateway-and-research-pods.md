<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The egress gateway and research pods" (bec6885e-fed1-40bd-a334-112e7d27cb5b); change it there. -->

# The egress gateway and research pods

### The egress gateway (AFK-1000, from afk-cell 0.1.16)

Each cell that runs sessions runs an egress gateway: `afk-gateway` in its own namespace, Envoy v1.39.4, two replicas. Why it is built this way is [ADR 0072](../../adr/0072-a-cells-egress-gateway-is-the-session-pods-only-way-out-and-holds-their-credentials.md).
- **The sessions namespace's NetworkPolicy** lets its pods reach exactly three things: the agent's `:8083`, the cell's resolver and the gateway's `:3128` (the explicit proxy), `:8080` (the model listener) and `:4318` (the Kiro telemetry listener, AFK-7065).

The gateway's other bullets are in parts of their own, in this order. An *above* or a *below* in a part follows that order.

- [The egress gateway: DNS, checks and builds, and its config](the-egress-gateway-dns-checks-and-builds-and-its-config.md): the cell's resolver, check and build pods, the orders and the ConfigMaps they render (size, revocations, sessions' variants, what every replica serves), a session's wait for its route, the alerts, and a cell with registries of its own.
- [The egress gateway: its memory, the kill switch and what it sits behind](the-egress-gateway-its-memory-the-kill-switch-and-what-it-sits-behind.md): Envoy's memory and the bounds worked out from its limit, the kill switch at the gateway, and an outer gateway, a company's proxy or a network that re-signs TLS.
- [The egress gateway: tokens, certificates, credentials, its log and entries](the-egress-gateway-tokens-certificates-credentials-its-log-and-entries.md): a session's token and forwarder, the gateway's CA, the credentials it puts in (Claude, Kiro and their slots, the telemetry listener), its request log, a product's entries and a client's read uses.

### Research pods (AFK-1007, from the release carrying 0d7dcc0)

A session's `research` request runs in a research pod, one per parent session, in its cell. Why it is built this way is [ADR 0086](../../adr/0086-a-session-reaches-the-open-web-through-a-research-session-that-holds-no-data.md).
- **What it is.** A Sandbox made through the agent's `session` action with job `research`, named `s-<its own id>`, in the parent client's sessions namespace behind the same NetworkPolicy. `researchPodArgs` (`cell-agent/templates.mts`) drops the product, services, files, mise cache and any warm claim, so it mounts only its own disk, secrets and tmp. It is admitted at a conversation's size and reported like a session.
- **Its boot** (`src/lib/cells/research.ts`) is a ticket like a session's. It names no repos and no credentials, and carries `research: { model, browser }`. The runner sees `boot.research` and serves research requests (`src/lib/research/pod.ts`) instead of a session. On a Kiro account (AFK-7049) `researchBoot` names the engine (`kiroEngineOf`), maps afk's alias to the account's own model ID (`providerModelId`) and holds only the key's placeholder (`KIRO_API_KEY` is the gateway placeholder), and the runner drives kiro-cli over ACP in Claude Code's place ([Providers: Kiro accounts](../providers/providers-the-floor-afks-accounts-at-a-glance-and-an-api-key/providers-kiro-accounts.md)).
- **Its token** is `afkresearch.…`, held only in the hub's memory (`src/lib/research/tokens.ts`). It reaches `POST /api/runner/<id>/inbox` (the next request, held 25 s) and `/events` (an answer), through the agent's runner forwarder, and only from the cell serving its parent's client.
- **At the gateway** its token names job `research`, whose variant of its product has no entries or injections; on a Kiro account it meets that account's own management and runtime hosts through the account's slot (AFK-7049). It is the one open variant (AFK-1008), and is refused IP literals, local and cluster names, and the hub's domain.
- **Its verdict.** It runs while it boots and while its parent's runner pulls from its pod. Otherwise it is deleted and its gateway tokens are revoked. A hub restart forgets it, so it is deleted, and the parent's next request makes another.
- **The record.** Each request is a `research_runs` row on the parent; from the `hub` delivery that carried AFK-13540's change at 19:33 UTC on 9 Dec 2026, a request whose resumed turn failed before fetching anything is two, the retry's own. The gateway logs the pod's hosts under the pod's id (`research_runs.pod_id`), job `research`.
- **AFK-1384** proved it on the fixture hub.
