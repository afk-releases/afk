<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Cells" (7c522b81-4c37-4ce3-81c0-dce7f042de28); change it there. -->

# Cells

A cell is a workshop that serves one or more of an AFK's clients (epic AFK-805, part H6, built by AFK-811 on 13 Oct 2026). Each client is served by one cell, the way it runs on one Claude account. A cell holds its clients' sessions (AFK-639), the lander's checks for their repos (AFK-812), their builds, and their products' integration and demo environments (AFK-814). This document is how a cell is made, how it reaches its hub, and what fences it. The hub it joins is in Dev Squad's AFK. Why it is built this way is [ADR 0069](../adr/0069-a-cell-dials-out-to-its-hub-and-its-agent-alone-holds-the-hubs-certificate.md).

This page is the index. The text lives in the parts below, in `architecture/cells/`, each short enough to read whole. Edit the part, not this page.

- [What a cell is made of](cells/what-a-cell-is-made-of.md): the `afk-cell` chart, its two releases, the agent and what it runs.
- [Environments](cells/environments.md): the integration and Dos' own environments a cell runs, and their clusters.
- [Joining, clients' secrets and the fence](cells/joining-clients-secrets-and-the-fence.md): joining, and the connection; clients' secrets; the fence; assigning clients.
- [Self-upgrade, images, deliveries and a lander's check](cells/self-upgrade-images-deliveries-and-a-landers-check.md): self-upgrade; platform images; a delivery's build and copy; a lander's check.
- [A cell's fence changes by delivery](cells/a-cells-fence-changes-by-delivery.md): a fence changes by delivery; copying the agent's image by hand; the deliverer; the fence probe's checks; how a cell sharing its hub's cluster retires, by a delivery of its fence target (AFK-4994); the fc9fe04 move.
- [Sessions, toolchains and warm pools](cells/sessions-toolchains-and-warm-pools.md): sessions, uploads and the relay; toolchains (AFK-1070); warm pools (AFK-966).
- [The egress gateway and research pods](cells/the-egress-gateway-and-research-pods.md): the egress gateway (AFK-1000); research pods (AFK-1007).
- [Admission and a sandboxed cell](cells/admission-and-a-sandboxed-cell.md): admission and the capacity reading; a sandboxed cell (AFK-1135).
- [The kind version matrix](cells/admission/the-kind-version-matrix.md): `deploy/local/matrix.sh`, a pressure proof on each Kubernetes version kind publishes; its last results, and when it runs again (AFK-6901).
- [An installation's own cells, how it stands and known limits](cells/an-installations-own-cells-how-it-stands-and-known-limits.md): an installation's own cells; sessions as they stood on 15 and 17 Oct 2026; as it stands; known limits.
