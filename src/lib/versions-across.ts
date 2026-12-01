import { listClients } from "./store/bound/clients";
import { listProductNames } from "./store/bound/products";
import { isReading, isUnread, type ReleasesWaiting, type VersionsAcrossPayload, type VersionsAcrossRow, type VersionsPayload } from "./domain/releases";
import { leadVersion } from "./versions";

/* ---------------------------------------------------------------------------
 * Releases at a client and at All clients (AFK-5513, the design's board
 * *Releases at All clients*): a row per product at its newest moving
 * release, else its newest, with how many more are moving and how many
 * were refused or rolled back in the last day. A row opens that product's
 * Releases at that release (AFK-12340). A product whose places declare nothing says so;
 * one whose read fails says that, rather than vanishing (AFK-1725), and so
 * does one whose first reading after a boot is still under way (AFK-5438),
 * or failed (AFK-8806).
 *
 * The caller says which products and how to read each, cut to the person's
 * sight (`/api/releases`), so a product they can't reach is never read.
 * ------------------------------------------------------------------------- */

const DAY_MS = 24 * 60 * 60 * 1000;

/** One product's row from its versions. */
export function acrossRowOf(payload: VersionsPayload, product: { slug: string; clientName: string }, now = new Date()): VersionsAcrossRow {
  const versions = payload.groups.flatMap((g) => g.versions);
  const base = { productId: payload.productId, slug: product.slug, name: payload.productName, clientName: product.clientName };
  if (!payload.placed) return { ...base, version: null, line: "No releases: none of its delivery targets declares a place" };
  // Each group leads with its own; the product's row with the newest of those.
  const leads = payload.groups.map((g) => leadVersion(g.versions)).filter((v): v is NonNullable<typeof v> => !!v);
  const version = leads.find((v) => v.tone === "moving") ?? leads.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
  if (!version) return { ...base, version: null, line: "No releases yet: nothing has been delivered to its places" };
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const moving = versions.filter((v) => v.tone === "moving" && v.key !== version.key).length;
  const refused = versions.filter((v) => (v.tone === "refused" || v.tone === "rolled-back") && Object.values(v.rungs).some((r) => (r.state === "refused" || r.state === "rolled-back") && (r.until ?? r.at ?? "") >= since)).length;
  const parts = [moving ? `${moving} more moving` : null, refused ? `${refused} refused or rolled back in the last day` : null].filter(Boolean);
  return { ...base, version, line: parts.length ? parts.join(" · ") : version.stands };
}

/** A product whose versions couldn't be read: a row that says so. */
function unreadRow(product: { id: string; slug: string; name: string; clientName: string }, error: unknown): VersionsAcrossRow {
  const why = error instanceof Error ? error.message : String(error);
  return { productId: product.id, slug: product.slug, name: product.name, clientName: product.clientName, version: null, line: "Its releases couldn't be read", unread: why.slice(0, 300) || "its read failed" };
}

/** A product whose first reading after a boot is still under way (AFK-5438): a row that says so, drawn whole on the nudge. */
function readingRow(product: { id: string; slug: string; name: string; clientName: string }): VersionsAcrossRow {
  return { productId: product.id, slug: product.slug, name: product.name, clientName: product.clientName, version: null, line: "Its releases are still being read", reading: true };
}

/**
 * A product whose first reading after a boot failed (AFK-8806): a row that
 * says so, in the warning tone a thrown read's row has, with `retryAt`, when
 * afk reads it again, which the page draws in its line and asks again just past.
 */
function failedRow(product: { id: string; slug: string; name: string; clientName: string }, retryAt: string): VersionsAcrossRow {
  return { productId: product.id, slug: product.slug, name: product.name, clientName: product.clientName, version: null, line: "Its releases couldn't be read", unread: "its first reading failed", retryAt };
}

/** Rows that move first, then by name. */
const rank = (r: VersionsAcrossRow) => (r.unread || r.reading ? 1 : r.version?.tone === "moving" ? 0 : r.version ? 2 : 3);

/** Releases across these products, each read by `read`; a product this board doesn't have is left out. */
export async function readVersionsAcross(productIds: string[], read: (id: string) => Promise<VersionsPayload | ReleasesWaiting | null>, now = new Date()): Promise<VersionsAcrossPayload> {
  const [names, clients] = await Promise.all([listProductNames(), listClients()]);
  const wanted = new Set(productIds);
  const products = names.filter((p) => wanted.has(p.id));
  const rows = await Promise.all(
    products.map(async (p) => {
      const clientName = clients.find((c) => c.id === p.clientId)?.name ?? "";
      try {
        const payload = await read(p.id);
        if (payload && isReading(payload)) return readingRow({ ...p, clientName });
        if (payload && isUnread(payload)) return failedRow({ ...p, clientName }, payload.retryAt);
        return payload ? acrossRowOf(payload, { slug: p.slug, clientName }, now) : null;
      } catch (e) {
        return unreadRow({ ...p, clientName }, e);
      }
    }),
  );
  const shown = rows.filter((r): r is VersionsAcrossRow => !!r);
  return { rows: shown.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r) };
}
