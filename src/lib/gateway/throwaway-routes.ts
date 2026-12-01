import { createHash } from "node:crypto";
import { getSetting, setSettingQuietly } from "../store/bound/settings";
import { cellsScope } from "../cells/openbao-jwt";
import type { EgressEntry } from "../cells/types";
import { clearWritten, holdingSlots, recordWritten, writtenCredentials } from "./written";
import { gatewayWritable, writeForClient } from "./writer";

/**
 * A throwaway's routes (AFK-3162): how a Do reaches the API hosts of its own
 * throwaway in the sandbox, through its cell's gateway, as a pinned copy's
 * holder reaches its copy (AFK-3726, `copy-driver.ts`).
 *
 * - **Its hosts are the group's own.** terraform-throwaway's executor reads
 *   them from Azure, never from what a branch's root says: each AKS
 *   cluster's API server, and each public IP the group holds.
 * - **The holding session alone reaches them.** The orders give it a variant
 *   of its own with these entries beside its job's, so every other session,
 *   of any product or job, is refused them. No allow-list entry names them.
 * - **A cluster's is inspected against its own CA**, with the Do's token put
 *   in as the bearer: the gateway holds the token, and the Do's kubeconfig
 *   names the gateway's CA and no token. A public IP's is tunnelled on 443.
 * - **They go with the throwaway.** Destroy and the sweep (which also takes a
 *   closed todo's group) close a group's routes, and the orders name them no
 *   more. An apply that ends after the sweep deleted its group opens routes
 *   to nothing (AFK-5134), so the sweep also closes a product's routes whose
 *   group its sandboxes' listings no longer hold.
 */

/** A host a throwaway serves, as the executor read it from the group. */
export interface ThrowawayHost {
  host: string;
  /** 443 unless named. */
  port?: number;
  /** A cluster's API server: its CA, checked as the upstream's only trust root. */
  ca?: string;
  /** The bearer the gateway puts in for it (a cluster's ServiceAccount token); never handed to the session. */
  token?: string;
}

/** A group's routes as kept: its holder, and each host with the key its bearer is written under. */
interface Stored {
  client: string;
  product: string;
  session: string;
  hosts: { host: string; port?: number; ca?: string; credential?: string }[];
  /** When they opened, in ms: a sweep closes an unlisted group's only where they opened before its listing began. */
  opened?: number;
}

const KEY = "throwaway_routes";

async function read(): Promise<Record<string, Stored>> {
  try {
    return JSON.parse((await getSetting(KEY)) ?? "{}") as Record<string, Stored>;
  } catch {
    return {};
  }
}

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** The key a host's bearer is written under: one per client, product, group and host, never truncated into another's. */
export function throwawayCredentialKey(clientId: string, productId: string, group: string, host: string): string {
  return `tw-${createHash("sha256").update(`${clientId}\0${productId}\0${group}\0${host}`).digest("hex").slice(0, 32)}`;
}

export function throwawayCredentialRemote(clientId: string, productId: string, group: string, host: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/throwaways/${group}/${host}`;
}

const g = globalThis as unknown as { __afkThrowawayRoutes?: Promise<unknown> };

/**
 * Each read-modify-write of the routes as one step: an open and a close
 * overlapping (an apply's end beside the sweep's clock) would otherwise write
 * back a group the other had closed. On globalThis, since the tool and the
 * sweep's clock run in different bundles.
 */
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const next = (g.__afkThrowawayRoutes ?? Promise.resolve()).then(fn, fn);
  g.__afkThrowawayRoutes = next.catch(() => {});
  return next;
}

/**
 * Open a group's routes for the session that applied it, replacing any it
 * had: each bearer written for the gateway, and the hosts kept for the
 * orders. Refused where no gateway reads them, on a Mac.
 */
export async function openThrowawayRoutes(o: { group: string; client: string; product: string; session: string; hosts: ThrowawayHost[] }): Promise<void> {
  if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway routes a throwaway");
  for (const h of o.hosts) if (!HOST.test(h.host)) throw new Error(`a throwaway's host must be a host name or address: got "${h.host}"`);
  const hosts: Stored["hosts"] = [];
  for (const h of o.hosts) {
    const port = h.port && h.port !== 443 ? { port: h.port } : {};
    if (!h.token) {
      hosts.push({ host: h.host, ...port, ...(h.ca ? { ca: h.ca } : {}) });
      continue;
    }
    const key = throwawayCredentialKey(o.client, o.product, o.group, h.host);
    const remoteKey = throwawayCredentialRemote(o.client, o.product, o.group, h.host);
    // The slot claimed across its write and its record (AFK-9370), so the dropped sweep lands wholly before or after.
    await holdingSlots([{ client: o.client, path: remoteKey }], async () => {
      await writeForClient(o.client, [{ path: remoteKey, key, data: { value: `Bearer ${h.token}` } }]);
      await recordWritten(key, { client: o.client, remoteKey, property: "value", product: o.product, session: o.session, throwawayGroup: o.group, writtenAt: Date.now() });
    });
    hosts.push({ host: h.host, ...port, ...(h.ca ? { ca: h.ca } : {}), credential: key });
  }
  // One step: the group's entry replaced in the map as it is now.
  const stale = await serially(async () => {
    const all = await read();
    const before = all[o.group]?.hosts.flatMap((h) => (h.credential ? [h.credential] : [])) ?? [];
    all[o.group] = { client: o.client, product: o.product, session: o.session, hosts, opened: Date.now() };
    await setSettingQuietly(KEY, JSON.stringify(all));
    return before;
  });
  // A bearer the group held before and holds no more, written empty. A refusal is only said: the routes are open, and the
  // dropped sweep writes the bearer empty once the group closes (AFK-9290).
  const kept = new Set(hosts.flatMap((h) => (h.credential ? [h.credential] : [])));
  const gone = new Set(stale.filter((k) => !kept.has(k)));
  if (gone.size) await clearBearers(Object.entries(await writtenCredentials()).filter(([k]) => gone.has(k)), `the bearers group ${o.group} no longer holds`);
}

/** Bearers written empty and forgotten, a refusal said and left for the dropped sweep (`clearDroppedSlots`), which retries a closed group's. */
async function clearBearers(judged: Parameters<typeof clearWritten>[0], what: string): Promise<void> {
  await clearWritten(judged, what).catch(() => {});
}

/** Close groups' routes, answering how many hosts went. */
export async function closeThrowawayRoutes(groups: string[]): Promise<number> {
  return (await close((all) => groups.filter((x) => x in all), groups)).hosts;
}

/**
 * Close a product's routes whose group no listing of its sandboxes holds
 * (AFK-5134): an apply's routes opened after the sweep deleted its group.
 * Only those open since before `listedFrom`, when the first listing began, so
 * an apply that made its group after the listing keeps its routes. Answers
 * the groups closed.
 */
export async function closeUnlistedThrowawayRoutes(product: string, listed: Set<string>, listedFrom: number): Promise<string[]> {
  return (await close((all) => Object.entries(all).filter(([x, s]) => s.product === product && !listed.has(x) && (s.opened ?? 0) < listedFrom).map(([x]) => x))).groups;
}

/** Close the groups `pick` chooses from the routes as they are, in one step with the write, and every bearer recorded for them or for `also`. */
async function close(pick: (all: Record<string, Stored>) => string[], also: string[] = []): Promise<{ groups: string[]; hosts: number }> {
  const gone = await serially(async () => {
    const all = await read();
    const going = pick(all);
    if (!going.length) return { groups: going, hosts: 0 };
    const hosts = going.reduce((sum, x) => sum + all[x].hosts.length, 0);
    for (const x of going) delete all[x];
    await setSettingQuietly(KEY, JSON.stringify(all));
    return { groups: going, hosts };
  });
  // Every bearer recorded for these groups written empty, so none outlives its throwaway, whether or not its routes were still kept.
  const groups = new Set([...gone.groups, ...also]);
  if (!groups.size) return gone;
  const written = await writtenCredentials();
  await clearBearers(Object.entries(written).filter(([, w]) => w.throwawayGroup && groups.has(w.throwawayGroup)), "closed throwaways' bearers");
  return gone;
}

/** A product's open routes, by the session that holds them: the entries its own variant adds. */
export async function throwawayRoutesOf(clientId: string, productId: string): Promise<Map<string, EgressEntry[]>> {
  const out = new Map<string, EgressEntry[]>();
  for (const s of Object.values(await read())) {
    if (s.client !== clientId || s.product !== productId) continue;
    const entries = out.get(s.session) ?? [];
    for (const h of s.hosts) {
      const port = h.port ? { port: h.port } : {};
      entries.push(
        h.credential
          ? { host: h.host, ...port, mode: "inspect", upgrades: ["websocket", "SPDY/3.1"], ...(h.ca ? { upstreamCa: h.ca } : {}), inject: [{ header: "authorization", credential: h.credential }] }
          : { host: h.host, ...port, mode: "tunnel" },
      );
    }
    out.set(s.session, entries);
  }
  return out;
}

/** The groups whose routes are open, so the orders put in their bearers alone. */
export async function openThrowawayGroups(): Promise<Set<string>> {
  return new Set(Object.keys(await read()));
}
