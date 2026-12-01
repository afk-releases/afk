import type { Product } from "./domain/products";
import { getProduct, getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { getMacJob, macJobsOfSession, updateMacJob } from "./store/bound/macs";
import { leaseUp, type MacJob } from "./mac-service/types";
import { relayOf, type LeaseRelay } from "./mac-service/job-reach";
import { log } from "./log";
import { askRunner } from "./simulators";

/**
 * A Do's leased simulator onto its own pinned copy, or stg-hub under its
 * staging lease (AFK-11888), through a page relay in the Do's pod
 * (`page-relay.ts`), on the terms the Security standard's *Mac hosts* sets
 * (AFK-11854):
 *
 * - **The origin is the hub's.** The copy this session holds
 *   (`copyDriversOf`), or the staging place whose lease this session holds
 *   and still stands (`proofStands`); never a host the session, the
 *   simulator or a request names.
 * - **One lease reaches it.** The relay opens only on the session's one
 *   simulator lease up, and no other lease of the session opens beside it
 *   (`openSimulator`), since a Mac fences a session's leases as one user;
 *   its port is refused to every other lease's `reach` (`reachFromLease`).
 * - **It ends with the lease.** The lease is marked before the relay
 *   opens, every end of a marked lease erases its device rather than keeping
 *   it (`simulators.ts`), and the runner's relay is ended with it; the
 *   session's end ends the runner, and its relay with it.
 */

export type RelayTo = LeaseRelay["to"];

/** What the relay needs of afk's records, apart so a test can stand in for them. */
export interface RelayReads {
  /** The hosts of the copies `sessionId` holds of `product`, in its client's cell. */
  copyHosts(product: Product, sessionId: string): Promise<string[]>;
  /** The host of the staging place whose lease `sessionId` holds and still stands, or null. */
  stagingHost(product: Product, sessionId: string): Promise<string | null>;
  /** Have the session's runner open the lease's relay onto `origin`, or end it. */
  runner(sessionId: string, ask: { lease: string; origin?: string; close?: boolean }): Promise<{ port?: number; error?: string }>;
  /** Give the lease the port with `reach`. */
  reach(sessionId: string, leaseId: string, port: number): Promise<{ url: string }>;
  /** Open a URL in the lease's Safari. */
  openUrl(sessionId: string, leaseId: string, url: string): Promise<unknown>;
}

async function realReads(): Promise<RelayReads> {
  const [{ copyDriversOf }, { stagingDriversOf }, { proofStands }, { gatewayRevocations }, { writtenCredentials }, { reachFromLease }, { onSimulator }] = await Promise.all([
    import("./gateway/copy-driver"),
    import("./gateway/staging-driver"),
    import("./gateway/proof-driver"),
    import("./gateway/revocations"),
    import("./gateway/written"),
    import("./mac-service/session-jobs"),
    import("./mac-service/sim-ops"),
  ]);
  return {
    copyHosts: async (product, sessionId) => (await copyDriversOf(product)).filter((d) => d.session === sessionId).map((d) => d.host),
    stagingHost: async (product, sessionId) => {
      const places = await stagingDriversOf(product);
      const revoked = await gatewayRevocations(Date.now());
      const lease = Object.values(await writtenCredentials()).find((w) => w.product === product.id && w.session === sessionId && proofStands(w, places, revoked));
      return lease?.environmentHost ?? null;
    },
    runner: askRunner,
    reach: async (sessionId, leaseId, port) => ({ url: String((await reachFromLease(sessionId, leaseId, port)).url) }),
    openUrl: (sessionId, leaseId, url) => onSimulator(sessionId, leaseId, { op: "openurl", url }),
  };
}

/** The origin `to` names for this session, from afk's own records, or why there is none. */
export async function relayOrigin(product: Product, sessionId: string, to: RelayTo, reads: RelayReads): Promise<string> {
  if (to === "copy") {
    const hosts = await reads.copyHosts(product, sessionId);
    if (hosts.length === 0) throw new Error("you hold no pinned copy in your cell: start one with pinned_copy first");
    if (hosts.length > 1) throw new Error(`you hold ${hosts.length} pinned copies: end all but the one to open (pinned_copy with end)`);
    return `https://${hosts[0]}`;
  }
  const host = await reads.stagingHost(product, sessionId);
  if (!host) throw new Error("you hold no staging lease that stands: lease one with staging_steps or staging_reads first");
  return `https://${host}`;
}

/** The session's simulator leases that are up, oldest first. */
async function leasesUp(sessionId: string): Promise<MacJob[]> {
  return (await macJobsOfSession(sessionId)).filter((j) => j.kind === "simulator" && leaseUp(j));
}

/** The product, where the session is a Do on it; refused otherwise. */
async function doProduct(sessionId: string, productId: string): Promise<Product> {
  const session = await getSession(sessionId);
  const todo = session?.altitude === "todo" ? await getTodo(session.attachId) : null;
  const product = todo?.productId === productId ? await getProduct(productId) : null;
  if (session?.job !== "do" || !product) throw new Error("only a Do opens its simulator on its own copy or stg-hub");
  return product;
}

/** The lease a relay opens on: the one named, or the newest, and the session's only lease up. */
async function relayLease(sessionId: string, named: string | undefined): Promise<MacJob> {
  const up = await leasesUp(sessionId);
  const lease = named ? up.find((j) => j.id === named || j.result?.udid === named) : up.at(-1);
  if (!lease) throw new Error(named ? `no simulator lease ${named} of yours is up` : "you have no simulator up: open_simulator first");
  if (up.length > 1) throw new Error("a page relay opens on your only simulator, since the Mac fences your leases as one: close_simulator the others first");
  return lease;
}

/** A path on the page's own board, or why not. */
function boardPath(path: string | undefined): string {
  const p = path ?? "/";
  if (!p.startsWith("/") || p.startsWith("//")) throw new Error("path is a path on the page's own board, starting with /");
  return p;
}

/**
 * Mark the lease as relayed onto `origin`, before anything opens, so every
 * end of it erases its device (AFK-11888); a lease already relayed onto
 * another origin is refused.
 */
async function markRelayed(lease: MacJob, to: RelayTo, origin: string): Promise<void> {
  const had = relayOf(lease);
  if (had && had.origin !== origin) throw new Error(`this lease's relay opens ${had.origin}: close_simulator it and lease a fresh one for another origin`);
  if (!had) await updateMacJob(lease.id, { result: { ...(lease.result ?? {}), relay: { to, origin } } }, "live");
}

/**
 * Open the session's simulator onto its own pinned copy or stg-hub, at
 * `path`: the relay opened in its pod, the lease given its port, and the page
 * opened in Safari. Only a Do on the product, and only on its one lease up.
 */
export async function openPageRelay(
  sessionId: string,
  productId: string,
  opts: { to: RelayTo; lease?: string; path?: string },
  reads?: RelayReads,
): Promise<Record<string, unknown>> {
  const r = reads ?? (await realReads());
  const product = await doProduct(sessionId, productId);
  const path = boardPath(opts.path);
  const lease = await relayLease(sessionId, opts.lease);
  const origin = await relayOrigin(product, sessionId, opts.to, r);
  await markRelayed(lease, opts.to, origin);
  const opened = await r.runner(sessionId, { lease: lease.id, origin });
  if (!opened.port) throw new Error(`your runner did not open the relay: ${opened.error ?? "it named no port"}`);
  const fresh = (await getMacJob(lease.id)) ?? lease;
  await updateMacJob(lease.id, { result: { ...(fresh.result ?? {}), relay: { to: opts.to, origin, port: opened.port } } }, "live");
  const { url } = await r.reach(sessionId, lease.id, opened.port);
  const page = `${url}${path}`;
  await r.openUrl(sessionId, lease.id, page);
  log.info("simulators", `session ${sessionId}: lease ${lease.id} opened ${origin} through its page relay`);
  return {
    lease: lease.id,
    origin,
    url: page,
    note: `Safari on your simulator opened ${origin}${path} as your driver, at ${url}. Open another page there with the simulator tool's openurl on ${url}/…. The relay ends with this lease, and the lease's device is erased when it ends, a rest included.`,
  };
}
