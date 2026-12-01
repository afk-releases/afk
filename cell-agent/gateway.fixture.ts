// A fixture of the gateway's tests, and of measuring it: orders the size of a real cell's.

import type { EgressEntry, GatewayOrders } from "./gateway.mts";
import { BASE_LIST } from "../src/lib/gateway/base-list.ts";
import { openVariant, researchVariant, unreviewedVariant } from "../src/lib/gateway/orders.ts";

/**
 * Orders shaped as afk-integration's were on 22 Oct 2026 (AFK-1887), as
 * `gatewayOrders` builds them: the base list, three clients each with its
 * own five variants, and per product its own, an ops manager's (whose
 * credential it inspects in), research, check, build and environment, with
 * `hosts` hosts each product names, its siblings' among them.
 */
export function integrationOrders(publicKey: string, hosts: number, products: number): [GatewayOrders, Set<string>, Set<string>] {
  const certified = new Set(BASE_LIST.filter((e) => e.mode === "inspect").map((e) => e.host));
  const held = new Set<string>();
  const clients = ["c1", "c2", "c3"].map((client, ci) => {
    const ids = Array.from({ length: Math.ceil(products / 3) - (ci < products % 3 || products % 3 === 0 ? 0 : 1) }, (_, i) => `0f7c0b1e-${client}-4222-8333-${String(i).padStart(12, "0")}`);
    const named = (i: number): EgressEntry => ({ host: `host-${i}.example.com`, mode: i % 2 ? "tunnel" : "inspect", ...(i % 2 ? {} : { rules: [{ methods: ["GET", "HEAD"] }] }) });
    const variants = ids.flatMap((id, n) => {
      const entries = Array.from({ length: hosts }, (_, i) => named(i));
      const token = `${client}-${id}-ops_manager-TOKEN`;
      held.add(token);
      // The ops manager's credential goes in on the product's first inspected host.
      const ops = entries.map((e, i) => (i === 0 && e.mode === "inspect" ? { ...e, inject: [{ header: "authorization", credential: token }] } : e));
      const open = n % 2 === 0;
      return [
        { id, open, entries },
        { id, job: "ops_manager", open, entries: ops },
        researchVariant(id, []),
        ...["check", "build", "environment"].map((job) => unreviewedVariant(id, job, open, entries)),
      ];
    });
    const own = `client-${client}`;
    return {
      id: client,
      model: { header: "x-api-key" as const, credential: `${client}-claude` },
      products: [...variants, { id: own, open: true, entries: [] }, researchVariant(own, []), ...["check", "build", "environment"].map((job) => unreviewedVariant(own, job, true, []))].map((p) => openVariant(p)),
    };
  });
  for (let i = 0; i < hosts; i++) certified.add(`host-${i}.example.com`);
  for (const c of clients) held.add(c.model.credential);
  return [{ publicKey, revoked: {}, base: BASE_LIST, clients, credentials: [] }, certified, held];
}

/**
 * The gateway's bootstrap as a test's Envoy runs it (AFK-8988): its overload manager reads the cgroup Envoy runs
 * in, which in a gateway pod is Envoy's own container and in a session's pod is the whole session, GBs past the
 * chart's limit, so there it would stop taking connections at once. Here it reads Envoy's own heap instead,
 * against the same bytes, with the same actions.
 */
export function ownHeap(bootstrap: any): any {
  const om = bootstrap.overload_manager;
  const cgroup = "envoy.resource_monitors.cgroup_memory";
  const heap = "envoy.resource_monitors.fixed_heap";
  const monitor = om.resource_monitors.find((m: any) => m.name === cgroup);
  monitor.name = heap;
  monitor.typed_config = { "@type": "type.googleapis.com/envoy.extensions.resource_monitors.fixed_heap.v3.FixedHeapConfig", max_heap_size_bytes: monitor.typed_config.max_memory_bytes };
  for (const a of om.actions) for (const t of a.triggers) if (t.name === cgroup) t.name = heap;
  return bootstrap;
}
