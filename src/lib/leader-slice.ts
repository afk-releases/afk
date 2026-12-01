import { kube, ownNamespace, type Kube } from "./cells/kube";
import { log } from "./log";

/**
 * The door reaches a hub's leader alone (AFK-1066). The chart's `afk-hub`
 * Service has no selector: its one EndpointSlice, `AFK_LEADER_SLICE`, is
 * the chart's, with its ports and labels, and the leader writes only its
 * `endpoints`, its own pod's address, on taking the lease and at each
 * renewal (`leader.ts`). Rewriting it each time puts it back after anything
 * else wrote it, a delivery of the chart included. The server may read and
 * update that one slice and nothing else (the chart's Role).
 *
 * A server booting takes its own address out first (`withdrawLeader`,
 * AFK-5772), before it stands for the lease: a leader that exits on a lost
 * lease, a crash or an OOM kill never reaches its SIGTERM code, and the
 * kubelet restarts its container in the same pod, at the address the slice
 * still names. Until a leader publishes again the slice names nobody, and
 * the door answers 503 at once: Envoy Gateway turns a rule whose Service has
 * no ready endpoint into a direct response (`- direct_response` in the
 * door's log), which nothing at the door can hold or retry. The write
 * carries the slice's `resourceVersion`, so it loses to a leader's write in
 * between.
 *
 * So an install's handover never empties it (AFK-8527): a leader stopping
 * points it at a warm standby in one write (`pointDoorAt`), drains, and
 * hands that standby the lease, and the standby holds what reaches it until
 * it serves (`leader.ts`). Only where no warm standby is noted, or the
 * write fails, does the leader take its own address out as it stops
 * (`withdrawLeader`, AFK-5335), and the door answer 503 at once until the
 * next leader publishes.
 *
 * Nothing to do where `AFK_LEADER_SLICE` or `POD_IP` is unset: a Mac, a
 * rehearsal tier.
 */
export async function publishLeader(given?: Kube): Promise<void> {
  const ip = process.env.POD_IP;
  if (!process.env.AFK_LEADER_SLICE || !ip) return;
  if (await pointDoorAt(ip, process.env.POD_NAME ?? null, given)) log.info("leader", `the door now reaches ${ip}`);
}

/**
 * Point the door at `ip` alone, in one write, so the slice never names
 * nobody between two servers: this pod's own as it leads, and a warm
 * standby's as a leader stops and hands it the lease (AFK-8527). True where
 * it wrote; false where the slice already pointed there.
 */
export async function pointDoorAt(ip: string, pod: string | null, given?: Kube): Promise<boolean> {
  const name = process.env.AFK_LEADER_SLICE;
  if (!name) return false;
  const api = given ?? kube();
  const path = `/apis/discovery.k8s.io/v1/namespaces/${ownNamespace()}/endpointslices/${name}`;
  const slice = await api.get(path);
  if (!slice) throw new Error(`there is no EndpointSlice ${name} to point at this server`);
  if (pointsAt(slice, ip, pod)) return false;
  if (!api.replace) throw new Error("this cluster API can't replace an object");
  await api.replace(path, { ...slice, endpoints: leaderEndpoints(ip, pod, ownNamespace()) });
  return true;
}

/**
 * Take this pod's address out of the slice where the slice names it, at
 * boot (AFK-5772) and as a leader stops (AFK-5335). True where it did; false
 * where the slice names another pod already, or there is nothing to do. A
 * leader that wrote the slice since it was read wins: the replace is refused
 * on its `resourceVersion`.
 */
export async function withdrawLeader(given?: Kube, stopping = false): Promise<boolean> {
  const name = process.env.AFK_LEADER_SLICE;
  const ip = process.env.POD_IP;
  if (!name || !ip) return false;
  const api = given ?? kube();
  const path = `/apis/discovery.k8s.io/v1/namespaces/${ownNamespace()}/endpointslices/${name}`;
  const slice = await api.get(path);
  if (!slice || !namesAddress(slice, ip)) return false;
  if (!api.replace) throw new Error("this cluster API can't replace an object");
  const eps = (slice.endpoints as { addresses?: string[] }[]).filter((e) => !e.addresses?.includes(ip));
  await api.replace(path, { ...slice, endpoints: eps });
  log.info("leader", `the door no longer reaches ${ip}, which ${stopping ? "is stopping" : "stands by"}`);
  return true;
}

/** Whether any endpoint in the slice has `ip` among its addresses. */
export function namesAddress(slice: Record<string, unknown>, ip: string): boolean {
  const eps = slice.endpoints as { addresses?: string[] }[] | undefined | null;
  return Array.isArray(eps) && eps.some((e) => e.addresses?.includes(ip));
}

export function leaderEndpoints(ip: string, pod: string | null, namespace: string): unknown[] {
  return [
    {
      addresses: [ip],
      conditions: { ready: true, serving: true, terminating: false },
      ...(pod ? { targetRef: { kind: "Pod", name: pod, namespace } } : {}),
    },
  ];
}

/**
 * Whether the slice already sends everything to `ip` alone, ready, and
 * names `pod` there where one is given: `deploy/hub/lead-last.sh` reads the
 * leader by its `targetRef` (AFK-5470), so a slice naming the address alone
 * is written again (AFK-8527).
 */
export function pointsAt(slice: Record<string, unknown>, ip: string, pod: string | null = null): boolean {
  const eps = slice.endpoints as { addresses?: string[]; conditions?: { ready?: boolean }; targetRef?: { name?: string } }[] | undefined | null;
  return (
    Array.isArray(eps) &&
    eps.length === 1 &&
    eps[0].addresses?.length === 1 &&
    eps[0].addresses[0] === ip &&
    eps[0].conditions?.ready === true &&
    (pod === null || eps[0].targetRef?.name === pod)
  );
}

/**
 * How the door tries afk's server, as the hub chart's `afk-hub.toServer`
 * sets it on every route to it (`door.yaml`, AFK-5335): a connect that takes
 * longer than `connectMs` fails, and a request that never reached a server
 * (a connect that failed or timed out, a connection reset before the request
 * went, a stream refused) is tried again up to `retries` times, backing off
 * from `backoffMs[0]` to at most `backoffMs[1]`, jittered by Envoy. That is
 * safe for a POST, since no server saw the request. Its span, `retries + 1`
 * connects and the backoffs between them at most, covers `HANDOVER_MS`, so a
 * request sent while the slice still names a leader that has gone lands on
 * the next one once it publishes. Envoy runs only 3 retries at once on a
 * cluster unless told more, and a handover meets 30 to 60 posts at once, so
 * `parallelRetries`. A slice that names nobody is answered 503 at once,
 * with no retry: Envoy Gateway answers such a rule itself, with no host to
 * try, which is why a handover never empties the slice (AFK-8527).
 */
export const DOOR_RETRY = { connectMs: 1_000, retries: 4, backoffMs: [250, 1_000] as const, parallelRetries: 1_024 };
