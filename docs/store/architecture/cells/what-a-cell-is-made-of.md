<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "What a cell is made of" (80d5a1c2-fbe4-4168-b617-2c489315a7ba); change it there. -->

# What a cell is made of

## What a cell is made of

The account of what a cell is made of is in three parts in `architecture/cells/what-a-cell-is-made-of`, the subjects this document held until 24 Nov 2026, each moved there when it outgrew one read (AFK-9782). *Above* and *below* in a part refer to the order of this list. Add to the part whose subject it is, and keep each part within one read.

1. [The chart and its two releases](what-a-cell-is-made-of/what-a-cell-is-made-of-the-chart-and-its-two-releases.md): `afk-cell-fence`, with the agent's ClusterRole, the client role, the agent's reads in `kube-system` and `external-secrets` (at a commit carrying AFK-13694, only those of the two its `systemReads` value names), the identities `sessionsKube` makes and the admission policies that hold them, fenced namespaces and explorers' identities; the namespaced `afk-cell`, which the agent upgrades itself; and the values each cell's directory holds.
2. [The agent, Zot, BuildKit and its other parts](what-a-cell-is-made-of/what-a-cell-is-made-of-the-agent-zot-buildkit-and-its-other-parts.md): a table row each for the agent, its wire to the hub and its own restarts; Zot, its mirrors, its builder password and who reads what; the cell's BuildKit; the fenced BuildKits and their line of builds; binfmt; and each client's namespaces.
3. [Retention, disks and the hub's own Zot](what-a-cell-is-made-of/what-a-cell-is-made-of-retention-disks-and-the-hubs-own-zot.md): what a cell's Zot keeps and what the train drops, Zot's disk and each BuildKit's disk, read and made room on before a build, and the hub's own Zot: its retention, its disk and a delivery's copy.
