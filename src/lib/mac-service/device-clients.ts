import { listClients } from "../store/bound/clients";
import { listDeviceClients } from "../store/bound/macs";
import { clientOfSession } from "../scope-of";
import { printerKey, printerOn, tillOn, type Mac, type MacJob, type MacNetworkDevice } from "./types";

/**
 * Whose a till or printer is (AFK-4143): a session leases, sees and acts on
 * a device only where a person has set, on Settings › Macs, that the device
 * on that Mac serves the client the session works for. One hub's pool serves
 * every client's sessions, and a till shows its client's screens and runs
 * its client's apps, so this fails closed: a device nobody set serves
 * nobody, a session whose client can't be read is served nothing, and a
 * device whose client has gone reads as set to none.
 *
 * The owner is keyed by Mac, kind and name (`printerKey`): a name is a
 * device's only identity, chosen on one Mac, so the same name on another
 * Mac is unassigned until it is set there.
 *
 * Every entry asks here: the lease (`submit`, and placement for one that
 * waits), each act on a leased till (`tillOfLease`) or printer (`printOn`),
 * and what the pool is said to have. A device that serves another client is
 * refused in the same words as one that serves nobody, so a refusal says
 * nothing of another client's devices.
 */

export type DeviceKind = MacNetworkDevice["kind"];

/** Who each device on each Mac serves, as read once: the client's id, or null. */
export type Served = (macId: string, kind: DeviceKind, name: string) => string | null;

const keyOf = (macId: string, kind: DeviceKind, name: string) => `${macId}\0${kind}\0${printerKey(name)}`;

/** Every device's client, read now; a setting naming a client that is gone counts as none. */
export async function readServed(): Promise<Served> {
  const [rows, clients] = await Promise.all([listDeviceClients(), listClients()]);
  const live = new Set(clients.map((c) => c.id));
  const served = new Map(rows.filter((r) => live.has(r.clientId)).map((r) => [`${r.macId}\0${r.kind}\0${r.key}`, r.clientId]));
  return (macId, kind, name) => served.get(keyOf(macId, kind, name)) ?? null;
}

/** Whether the device on this Mac serves this client. Nobody's device serves anyone, and no client is served nothing. */
export function serves(served: Served, macId: string, kind: DeviceKind, name: string, clientId: string | null): boolean {
  return clientId !== null && served(macId, kind, name) === clientId;
}

/** Where a person sets which client a device serves, said beside any refusal of a till or printer. */
export function whereServedIsSet(kind: DeviceKind): string {
  return `which client each ${kind} serves is a person's setting on Settings › Macs`;
}

/** The refusal for a device that serves none of the asker's clients, whoever's it is, or nobody's. */
export function notServed(kind: DeviceKind, name: string): string {
  return `${name} serves no client this session works for: ${whereServedIsSet(kind)}`;
}

/**
 * The pool as one client's session may see it: each Mac with only the tills
 * and printers on it that serve that client. What a session is told the pool
 * has, the devices it may name and where a lease of its may be placed all
 * come from this.
 */
export function poolFor(macs: Mac[], served: Served, clientId: string | null): Mac[] {
  return macs.map((m) => ({ ...m, network: m.network.filter((d) => serves(served, m.id, d.kind, d.name, clientId)) }));
}

/** The pool a session may see, read now. */
export async function poolForSession(macs: Mac[], sessionId: string | null): Promise<Mac[]> {
  const [served, clientId] = await Promise.all([readServed(), clientOfSession(sessionId)]);
  return poolFor(macs, served, clientId);
}

/** The device a lease names on a Mac, by name or devicectl identifier for a till, or null. */
function deviceOn(mac: Pick<Mac, "network">, job: Pick<MacJob, "kind" | "needs">): MacNetworkDevice | null {
  if (job.kind === "till") return tillOn(mac, job.needs.till ?? "");
  if (job.kind === "printer") return printerOn(mac, job.needs.printer ?? "");
  return null;
}

/** Refuse an act on a leased till or printer whose device on its Mac doesn't serve the lease's session's client. */
export async function assertLeaseServed(lease: Pick<MacJob, "kind" | "sessionId" | "macId">, device: MacNetworkDevice): Promise<void> {
  if (lease.kind !== "till" && lease.kind !== "printer") return;
  const [served, clientId] = await Promise.all([readServed(), clientOfSession(lease.sessionId)]);
  if (!lease.macId || !serves(served, lease.macId, lease.kind, device.name, clientId)) throw new Error(notServed(lease.kind, device.name));
}

/**
 * The live till and printer leases the rule now refuses, each with why: a
 * leased one whose device on its Mac doesn't serve its session's client, and
 * a queued one whose device, wherever in the pool it is found, serves none of
 * its session's clients. A queued one for a device no Mac lists waits on, as
 * before. Read after a change of owner and at each sweep, from the first
 * after a boot on.
 */
export async function leasesRefused(macs: Mac[], jobs: MacJob[]): Promise<{ job: MacJob; why: string }[]> {
  const leases = jobs.filter((j) => (j.kind === "till" || j.kind === "printer") && (j.state === "queued" || j.state === "leased"));
  if (leases.length === 0) return [];
  const served = await readServed();
  const clientOf = new Map<string | null, Promise<string | null>>();
  const out: { job: MacJob; why: string }[] = [];
  for (const job of leases) {
    if (!clientOf.has(job.sessionId)) clientOf.set(job.sessionId, clientOfSession(job.sessionId));
    const clientId = await clientOf.get(job.sessionId)!;
    const name = job.kind === "till" ? job.needs.till ?? "" : job.needs.printer ?? "";
    const on = (job.state === "leased" ? macs.filter((m) => m.id === job.macId) : macs.filter((m) => !m.forgottenAt))
      .map((m) => ({ mac: m, device: deviceOn(m, job) }))
      .filter((x): x is { mac: Mac; device: MacNetworkDevice } => x.device !== null);
    if (on.length === 0) continue;
    if (!on.some((x) => serves(served, x.mac.id, job.kind as DeviceKind, x.device.name, clientId))) out.push({ job, why: notServed(job.kind as DeviceKind, on[0].device.name || name) });
  }
  return out;
}

/** Where each queued till or printer lease may be placed, read now: a Mac whose device it names serves its session's client. */
export async function servedOnFor(jobs: MacJob[]): Promise<(job: MacJob, mac: Mac) => boolean> {
  const waiting = jobs.filter((j) => j.state === "queued" && (j.kind === "till" || j.kind === "printer"));
  if (waiting.length === 0) return () => false;
  const served = await readServed();
  const sessions = [...new Set(waiting.map((j) => j.sessionId))];
  const clients = new Map(await Promise.all(sessions.map(async (s) => [s, await clientOfSession(s)] as const)));
  return (job, mac) => {
    const device = deviceOn(mac, job);
    return device !== null && serves(served, mac.id, device.kind, device.name, clients.get(job.sessionId) ?? null);
  };
}
