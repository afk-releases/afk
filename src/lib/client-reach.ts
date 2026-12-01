import { getClient, listClients } from "./store/bound/clients";
import { listDocsFor } from "./store/bound/docs";
import { listProducts } from "./store/bound/products";
import { afkReadsOf, grantsOfClient } from "./store/bound/reach";
import type { AfkRead, AfkReadGroup, ClientReach } from "./domain/clients";
import { isPlatformProduct } from "./history/reach";
import { dayKey } from "./board-calendar";

/** The title the shared hub's terms are written under, in the operator's client tree (AFK-993). */
export const HUB_TERMS_TITLE = "The shared hub's terms";

/** How many log lines a page of the Settings card reads. */
export const READS_PAGE = 200;

/** A board-local day, YYYY-MM-DD, in the board's zone rather than the process's (AFK-8754). */
function dayOf(at: string): string {
  return dayKey(new Date(at));
}

/** Lines into one group per session per day, in the order the newest line of each came. */
export function groupReads(lines: AfkRead[]): AfkReadGroup[] {
  const groups = new Map<string, AfkReadGroup>();
  for (const line of lines) {
    const day = dayOf(line.at);
    const key = `${line.sessionId}|${day}`;
    let group = groups.get(key);
    if (!group) {
      group = { sessionId: line.sessionId, sessionLabel: line.sessionLabel, day, reads: 0, edits: 0, queries: 0, clones: 0, items: [] };
      groups.set(key, group);
    }
    if (line.kind === "edit") group.edits++;
    else if (line.kind === "history") group.queries++;
    else if (line.kind === "clone") group.clones++;
    else group.reads++;
    group.items.push(line);
  }
  return [...groups.values()];
}

/** A client's Settings view of its reach: its switch, its grants both ways, and afk's reads. */
export async function clientReach(clientId: string, before?: string): Promise<ClientReach | null> {
  const client = await getClient(clientId);
  if (!client) return null;
  const [products, clients, grants, lines] = await Promise.all([
    listProducts(),
    listClients(),
    grantsOfClient(clientId),
    afkReadsOf(clientId, { before, limit: READS_PAGE }),
  ]);
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const own = products.filter((p) => p.clientId === clientId);
  const readers = products
    .filter((p) => p.clientId !== clientId || client.productsApart)
    .map((p) => ({ id: p.id, name: p.name, clientId: p.clientId, clientName: names.get(p.clientId) ?? p.clientId }));
  const docLists = await Promise.all([
    listDocsFor({ clientId }).then((ds) => ds.map((d) => ({ id: d.id, title: d.title, where: client.name }))),
    ...own.map((p) => listDocsFor({ productId: p.id }).then((ds) => ds.map((d) => ({ id: d.id, title: d.title, where: p.name })))),
  ]);
  const platform = products.find(isPlatformProduct);
  const terms = platform
    ? (await listDocsFor({ clientId: platform.clientId })).find((d) => d.title === HUB_TERMS_TITLE)
    : undefined;
  return {
    productsApart: client.productsApart,
    productCount: own.length,
    given: grants.given,
    received: grants.received,
    readers,
    products: own.map((p) => ({ id: p.id, name: p.name })),
    documents: docLists.flat(),
    reads: groupReads(lines),
    readsBefore: lines.length === READS_PAGE ? lines[lines.length - 1].at : null,
    termsDocId: terms?.id ?? null,
  };
}
