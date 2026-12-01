import { afkOrigin } from "../afk-url";
import { getClient } from "../store/bound/clients";
import { listClientEgressEntries, listEgressEntries } from "../store/bound/egress";
import { listProducts } from "../store/bound/products";
import type { ClientEgressEntryRecord, EgressEntryRecord } from "../domain/delivery-chains";
import { productEntries } from "../gateway/allow-list";
import { BASE_LIST } from "../gateway/base-list";
import type { BuildSpec } from "./types";

/**
 * What a build or test VM may reach on a VM host (AFK-2502), sent with the
 * job as it is handed over (`BuildSpec.egress`), and never stored, so a
 * change to a product's list reaches its next job. The VM runner's proxy
 * holds the VM to it by name (`mac-agent/vm-runner.mts`), and the helper's
 * anchor drops anything that doesn't go through the proxy.
 *
 * - **Apple's services**, for Xcode's own downloads, and the two hosts
 *   CocoaPods and Homebrew read that a cell's base list doesn't hold.
 * - **afk's base list** (`base-list.ts`), by host alone. The proxy never ends
 *   TLS, so its rules don't hold here: a VM reaches GitHub and the registries
 *   as a tunnel, and could write to them with a credential of its own.
 * - **The product's own allow-list, its client's (AFK-11819) and its
 *   siblings'** (`productEntries`), by host and port, with nothing put in: a
 *   VM holds no credential of afk's.
 * - **Always held**: no VM runs open, as no session in a cell does (AFK-1008).
 * - **Refused:** the hub's own hostnames, which the agent widens to the
 *   hub's domains with the one it reaches its coordinator on, as a check's
 *   or build's in a cell are refused them.
 */
export const VM_APPLE = ["*.apple.com", "*.cdn-apple.com", "*.mzstatic.com"];
export const VM_EXTRA = ["cdn.cocoapods.org", "formulae.brew.sh"];

/** An entry as the proxy takes it: its host, with its port where that isn't 443. */
function allowed(e: { host: string; port?: number }): string {
  return e.port && e.port !== 443 ? `${e.host}:${e.port}` : e.host;
}

/**
 * The hub's own hostnames, which a VM is refused with everything under them.
 * Which further domains count as the hub's (a hostname's parent of three
 * labels or more) is decided once on the Mac's side, by the agent
 * (`withOwnHosts`), as a cell's agent decides it for its gateway.
 */
export function hubHostsOf(urls: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const u of urls) {
    if (!u) continue;
    try {
      const host = new URL(u).hostname.toLowerCase().replace(/\.$/, "");
      if (host.includes(".") && !/^[\d.]+$/.test(host)) out.add(host);
    } catch {
      // Not a URL: nothing to add.
    }
  }
  return [...out];
}

/** A VM's list for a product, from its entries, its client's and its siblings' (none where its client keeps products apart). */
export function vmEgressOf(productId: string | null, lists: { siblings: EgressEntryRecord[]; own: EgressEntryRecord[]; client?: ClientEgressEntryRecord[] }, hub: string[]): NonNullable<BuildSpec["egress"]> {
  const entries = productId ? productEntries(productId, lists.siblings, lists.own, lists.client) : [];
  const allow = [...new Set([...VM_APPLE, ...VM_EXTRA, ...BASE_LIST.map(allowed), ...entries.map(allowed)])];
  return { allow, refuse: hub };
}

/** The list for a job's repo's product, as the hub hands the job to its Mac. */
export async function vmEgressFor(spec: { repo?: { slug: string } | null }): Promise<NonNullable<BuildSpec["egress"]>> {
  const hub = hubHostsOf([afkOrigin(), process.env.AFK_URL, process.env.AFK_JOIN_URL]);
  const product = (await listProducts()).find((p) => p.slug === spec.repo?.slug) ?? null;
  if (!product) return vmEgressOf(null, { siblings: [], own: [] }, hub);
  const stored = await listEgressEntries();
  const apart = product.clientId ? ((await getClient(product.clientId))?.productsApart ?? false) : true;
  const family = apart || !product.clientId ? new Set([product.id]) : new Set((await listProducts()).filter((p) => p.clientId === product.clientId).map((p) => p.id));
  const siblings = stored.filter((e) => family.has(e.productId));
  const client = product.clientId ? await listClientEgressEntries(product.clientId) : [];
  return vmEgressOf(product.id, { siblings, own: stored.filter((e) => e.productId === product.id), client }, hub);
}
