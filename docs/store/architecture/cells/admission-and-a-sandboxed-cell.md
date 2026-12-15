<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Admission and a sandboxed cell" (ec5390f3-5f2d-4d9c-930a-9b27f2cc6520); change it there. -->

# Admission and a sandboxed cell

How a cell places sessions and checks, and how a sandboxed cell is fenced. The text is in four parts, read in this order; *above* and *below* in a part follow it.

1. [Session sizes and admission by node](admission/session-sizes-and-admission-by-node.md): every cell placed by Kubernetes once afk's own admission goes (AFK-2631), each job's size, learned sizes, pools by node (packing, which pool, the reserve, Do order, room per tick, waits and quota refusals), and a cell's budget.
2. [Kubernetes placement: priority, the queue and the cluster](admission/kubernetes-placement-priority-the-queue-and-the-cluster.md): the PriorityClasses and who preempts, the scheduler as the queue (the depth, finish before starting, a pod no node could take), and a shared pool; its own part, [what a cell's cluster can do, and growing a session in place](admission/kubernetes-placement-what-a-cells-cluster-can-do-and-growing-a-session-in-place.md), follows it.
3. [Room, pause, shares, and a landing's check in a cell](admission/room-pause-shares-and-a-landings-check-in-a-cell.md): room, pause and shares, the budgets of Dev Squad's, the fixture and the OVH cells, and a landing's check, the room afk held for it until AFK-2631, and its wait on its checks quota.
4. [A sandboxed cell](admission/a-sandboxed-cell.md): session and check pods under Kata (afk-cell 0.1.32 and later), the rootful fenced BuildKit, overhead and budget, what it costs, and turning it on.
