import { kube, ownNamespace } from "./cells/kube";
import type { HubLogContainer } from "./hub-log";
import { listPeople, personIdentities } from "./store/bound/people";
import { listPushDevices } from "./store/bound/push";

/**
 * What afk's server reads of its own pods, below the tools that read them
 * for a session (`tools/hub-log.ts`, AFK-4064) and the server's own readings
 * (`pod-terminated.ts`, AFK-6322): who a line's People masking knows, and a
 * pod's log through the server's `pods/log` right.
 */

/** Every person's name, email, issuer and subject, push endpoint and tailnet login afk holds: what a read of the hub's or a cell's log masks. */
export async function hubPeople(): Promise<string[]> {
  const out: string[] = [];
  for (const p of await listPeople()) {
    out.push(p.name, ...(p.email ? [p.email] : []));
    for (const i of await personIdentities(p.id)) out.push(i.issuer, i.subject);
  }
  for (const d of await listPushDevices()) out.push(d.endpoint);
  if (process.env.AFK_USER) out.push(process.env.AFK_USER);
  return out;
}

/** A pod's log, its live container's or, with `previous`, the one it restarted from. */
export async function podLog(pod: string, sinceSeconds: number, tailLines: number, container: HubLogContainer, previous: boolean): Promise<string> {
  const api = kube();
  if (!api.text) throw new Error("this cluster API can't read a pod's log");
  const q = new URLSearchParams({ container, sinceSeconds: String(sinceSeconds), tailLines: String(tailLines), timestamps: "true", ...(previous ? { previous: "true" } : {}) });
  return api.text(`/api/v1/namespaces/${ownNamespace()}/pods/${encodeURIComponent(pod)}/log?${q}`);
}

/** Kubernetes's answer where a container never restarted: there is no previous one to read. */
export const NO_PREVIOUS = /answered 400\b.*previous terminated container/i;
