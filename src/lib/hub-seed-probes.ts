import { opsScheduleBlock } from "./ops-schedule";
import type { Doc, DocMeta } from "./domain/documents";
import type { Product } from "./domain/products";

/** The fixture product the probes are added to, by slug, as the tier's seed makes it. */
const FIXTURE = "fixture";

/** The target Fixture's probes read: its stg, a delivery target its Ops policy names. */
const TARGET = "stg";

/** The store's calls the seed makes. */
export interface FixtureProbesStore {
  listProducts: (status?: "active") => Promise<Pick<Product, "id" | "slug">[]>;
  opsPolicyFor: (productId: string) => Promise<DocMeta | null>;
  getDoc: (id: string) => Promise<Doc | null>;
  updateDoc: (id: string, patch: { content?: string }) => Promise<Doc | null>;
  setDocAccepted: (id: string, accepted: boolean) => Promise<Doc | null>;
}

/**
 * The probe lines in every form (AFK-4639) for a hub's fixture board, whose
 * environment answers at `host`: a bare GET and a HEAD of its server's
 * Service, a TCP connect to its Postgres's, and a gRPC health check of its
 * own host through the cell's Gateway, the one place there that speaks
 * HTTP/2. A request to the server from inside carries no door's header, so
 * the board answers 403, which the HEAD expects. No gRPC server runs there,
 * so that line reads the HTTP status the Gateway answers, and fails.
 */
export function fixtureProbeLines(host: string): string[] {
  return [
    `probe: ${TARGET} http://afk-hub:2350/api/version`,
    `probe: ${TARGET} HEAD http://afk-hub:2350/api/version 403`,
    `probe: ${TARGET} tcp://afk-integration-pg:5432`,
    `probe: ${TARGET} grpcs://${host}:443`,
  ];
}

/**
 * Add Fixture's probes to its accepted Ops policy, once (AFK-4639): a
 * policy that already names a probe, one not accepted, or a board with no
 * Fixture is left as it is. The policy stays accepted, as the seed accepted
 * it. Says what it did.
 */
export async function addFixtureProbes(store: FixtureProbesStore, host: string): Promise<string> {
  const fixture = (await store.listProducts("active")).find((p) => p.slug === FIXTURE);
  if (!fixture) return "no Fixture product, so no probes are added";
  const meta = await store.opsPolicyFor(fixture.id);
  const doc = meta ? await store.getDoc(meta.id) : null;
  if (!doc || !meta?.acceptedAt) return "Fixture has no accepted Ops policy, so no probes are added";
  const block = opsScheduleBlock(doc.content);
  if (block === null) return "Fixture's Ops policy has no ops-schedule block, so no probes are added";
  if (/^\s*probe\s*:/m.test(block)) return "Fixture's Ops policy already names its probes";
  const content = doc.content.replace(block, `${block}${fixtureProbeLines(host).join("\n")}\n`);
  await store.updateDoc(doc.id, { content });
  await store.setDocAccepted(doc.id, true);
  return `Fixture's Ops policy probes its ${TARGET} in every form (AFK-4639)`;
}
