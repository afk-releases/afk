import { getClient } from "../store/bound/clients";
import { listClientEgressEntries, listEgressEntries } from "../store/bound/egress";
import { listProductsForClient } from "../store/bound/products";
import { getSetting } from "../store/bound/settings";
import type { Product } from "../domain/products";
import type { EgressEntryRecord } from "../domain/delivery-chains";
import { clientBaseHosts } from "./base-hosts";
import { ciKey, describeSpec, specOf } from "./allow-list";
import { ciTokenState, type CiTokenState } from "./ci-token";
import { visibleSuggestions } from "./suggestions";
import { credentialVariables } from "./credential-variables";
import { listClientConnections, listUses } from "../store/bound/connections";
import { connectionLabel } from "../connections/place";
import { readReach } from "./read-token";

/** One entry as a Settings card draws it: what it allows and puts in, beside its mode. */
export interface AllowListRow {
  host: string;
  port: number;
  mode: "tunnel" | "inspect";
  lines: string[];
  why: string;
  addedBy: string;
  updatedAt: string;
}

/** A product's allow-list as its Settings card draws it (AFK-1006). */
export interface AllowListView {
  readingCi: boolean;
  ci: CiTokenState | null;
  entries: AllowListRow[];
  /**
   * Its client's own list (AFK-11819), which its sessions reach too: each
   * row with `own` where the product's own entry on that host and port is
   * used in its place.
   */
  client: { name: string; entries: (AllowListRow & { own: boolean })[] };
  /** Its client's other products' hosts, which its sessions reach too. */
  siblings: { host: string; port: number; product: string }[];
  /** afk's base list as the cell serving its client is sent it (AFK-2149). */
  base: string[];
  suggestions: { host: string; fetches: number; days: number; verdict: "safe" | "unsafe" | null; why: string | null }[];
  /** The credentials' variables an inspected host may put in. */
  variables: string[];
  /**
   * Its client's read uses of code (AFK-9815), which every session of the
   * client reads through: the hosts each puts its key in on, whether they are
   * GitHub's, the owner or repos it reads, and the connection its key is from.
   */
  reads: { hosts: string; github: boolean; whole: boolean; under: string; client: string; connection: string }[];
}

/** A client's read uses of code as the allow-list card shows them. */
async function readsOf(clientId: string): Promise<AllowListView["reads"]> {
  const uses = (await listUses(clientId)).filter((u) => u.purpose === "read" && u.productId === null);
  if (!uses.length) return [];
  const client = (await getClient(clientId))?.name ?? "the client";
  const connections = new Map((await listClientConnections(clientId)).map((c) => [c.id, c]));
  return uses.flatMap((u): AllowListView["reads"] => {
    const c = connections.get(u.connectionId);
    const reach = c ? readReach(c, u.scope) : null;
    if (!c || !reach) return [];
    const connection = c.name ?? connectionLabel(c.tool, c.reach);
    if (reach.owner) {
      const under = reach.repos === "all" ? reach.owner : reach.repos.map((r) => `${reach.owner}/${r}`).join(" and ");
      return [{ hosts: "github.com / api.github.com", github: true, whole: reach.repos === "all", under, client, connection }];
    }
    return [{ hosts: new URL(reach.origin).host, github: false, whole: false, under: (reach.repos as string[]).join(" and "), client, connection }];
  });
}

/** An entry as a card's row draws it: the mode as its badge, so the lines leave it out. */
function rowOf(e: Omit<EgressEntryRecord, "productId">): AllowListRow {
  return { host: e.host, port: e.port, mode: e.mode, lines: describeSpec(specOf(e), e.port).filter((l) => l !== "Inspected" && !l.startsWith("Tunnelled")), why: e.why, addedBy: e.addedBy, updatedAt: e.updatedAt };
}

/** A client's own allow-list as its Settings card draws it (AFK-11819). */
export interface ClientAllowListView {
  entries: AllowListRow[];
}

export async function clientAllowListView(clientId: string): Promise<ClientAllowListView> {
  return { entries: (await listClientEgressEntries(clientId)).map(rowOf) };
}

export async function allowListView(product: Product): Promise<AllowListView> {
  const all = await listEgressEntries();
  const client = await getClient(product.clientId);
  const apart = client?.productsApart ?? false;
  const others = new Map((await listProductsForClient(product.clientId)).filter((p) => p.id !== product.id).map((p) => [p.id, p.name]));
  const own = all.filter((e) => e.productId === product.id);
  const ownKeys = new Set(own.map((e) => `${e.host}:${e.port}`));
  return {
    readingCi: (await getSetting(ciKey(product.id))) === "on",
    ci: await ciTokenState(product.id),
    entries: own.map(rowOf),
    client: {
      name: client?.name ?? "its client",
      entries: (await listClientEgressEntries(product.clientId)).map((e) => ({ ...rowOf(e), own: ownKeys.has(`${e.host}:${e.port}`) })),
    },
    siblings: apart ? [] : all.filter((e) => others.has(e.productId)).map((e) => ({ host: e.host, port: e.port, product: others.get(e.productId)! })),
    base: await clientBaseHosts(product.clientId),
    suggestions: (await visibleSuggestions(product.id)).map((s) => ({ host: s.host, fetches: s.fetches, days: s.days, verdict: s.verdict, why: s.why })),
    variables: [...(await credentialVariables(product))].sort(),
    reads: await readsOf(product.clientId),
  };
}
