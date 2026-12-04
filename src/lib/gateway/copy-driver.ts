import { listEnvironments } from "../store/bound/environments";
import { getProduct, listProducts } from "../store/bound/products";
import { deleteSetting } from "../store/bound/settings";
import type { Product } from "../domain/products";
import { cellHost, placeOfClientNow } from "../environments/place";
import { isCopy } from "../environments/spec";
import { refreshEnvironmentToken, stateKey } from "./environment-token";
import { clearWritten, writtenCredentials } from "./written";
import { log } from "../log";
import type { EgressEntry } from "../cells/types";

/**
 * A pinned copy's driver (AFK-3726): how the session holding a cluster copy
 * (`do-copy-…`, `environments/copies.ts`) signs in to it, with no person.
 * A copy of afk is a board behind its own sign-in that takes a driver token
 * for its own host (AFK-1367, `environment-driver.ts`).
 *
 * - **The hub mints one per copy's host**, as it does for an environment's,
 *   and writes it for the client's cells. Its record names the holder. It
 *   lives two hours and is minted again after one (`COPY_TOKEN_TTL_S`).
 * - **The gateway puts it in for that session alone**: the orders give the
 *   holder a variant of its own, its job's entries and the copy's host,
 *   inspected, with the token in `authorization`, and the copy's design
 *   origin ({@link designHostOf}), GET and HEAD alone with nothing put in,
 *   since a board's frames load from there (AFK-13013). Every other session
 *   of the product, of any job, is refused both hosts. No allow-list entry
 *   names them, since the copy is the session's own.
 * - **It goes with the copy.** The orders name a copy's token only while its
 *   row stands with that holder, and the egress sweep forgets the rest.
 *
 * The session never holds the token.
 */

/** A copy a session holds, in its client's cell, and the host it is served at. */
export interface CopyDriver {
  name: string;
  host: string;
  session: string;
}

/** The copies of `product` a session holds in its client's cell; none anywhere else. */
export async function copyDriversOf(product: Pick<Product, "id" | "clientId" | "slug">): Promise<CopyDriver[]> {
  const rows = (await listEnvironments(product.id)).filter((e) => isCopy(e.name) && e.state !== "failed" && e.holder?.startsWith("session:"));
  if (rows.length === 0) return [];
  const place = await placeOfClientNow(product.clientId);
  if (place.kind !== "cell") return [];
  return rows.map((e) => ({ name: e.name, host: cellHost(place.environments, product.slug, e.name), session: e.holder!.slice("session:".length) }));
}

/**
 * A copy's design origin (AFK-13013, ADR 0066): `designs-<host>`, one label
 * under the cell's wildcard as a product's extra names are (ADR 0070), as
 * afk's chart names it (`afk-integration.designHost`). Null where that label
 * would pass DNS's 63 characters, where the chart refuses to render.
 */
export function designHostOf(host: string): string | null {
  const name = `designs-${host}`;
  return name.split(".")[0].length <= 63 ? name : null;
}

/**
 * The entries the holder's variant gets for one copy: the copy's host, signed in with the token `credential` names,
 * its live channel's websocket upgrade let through (AFK-5085), and its design origin, read alone with nothing put in,
 * since a design's frame signs in to nothing (AFK-13013).
 */
export function holderEntries(host: string, credential: string): EgressEntry[] {
  const designs = designHostOf(host);
  return [
    { host, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential }] },
    ...(designs ? [{ host: designs, mode: "inspect" as const, rules: [{ methods: ["GET", "HEAD"] }] }] : []),
  ];
}

/** Whether a written record is a copy's token whose copy still stands with that holder. */
export function standsFor(drivers: CopyDriver[], w: { session?: string; environmentHost?: string }): boolean {
  return !!w.session && drivers.some((d) => d.session === w.session && d.host === w.environmentHost);
}

/** Mint and write the token of each copy `product`'s sessions hold, where it is due; `force` writes them all now. */
export async function refreshCopyTokensOf(product: Pick<Product, "id" | "clientId" | "slug">, now = Date.now(), force = false): Promise<CopyDriver[]> {
  const drivers = await copyDriversOf(product);
  for (const d of drivers) {
    const state = await refreshEnvironmentToken(product.id, d.host, now, force, { session: d.session });
    if (state?.error) log.warn("gateway", `${d.name}'s driver token: ${state.error}`);
  }
  return drivers;
}

/**
 * Every copy's token where it is due, and every record of a copy that has
 * ended, or changed hands, written empty and forgotten with its state. The
 * egress sweep's.
 */
export async function refreshCopyTokens(now = Date.now()): Promise<void> {
  const written = await writtenCredentials();
  // A pinned copy's own records: a throwaway's bearer (AFK-3162), a proof's lease (AFK-6794), a staging cluster's (AFK-7223) and Azure's reader's (AFK-5537)
  // name a session too, and each goes its own way.
  const recorded = Object.entries(written).filter(([, w]) => w.session && w.product && !w.throwawayGroup && !w.proof && !w.stagingCluster && !w.azureReader);
  const live = new Map<string, CopyDriver[]>();
  for (const product of await listProducts()) {
    const drivers = await refreshCopyTokensOf(product, now).catch((e) => {
      log.warn("gateway", `${product.slug}'s copies' driver tokens: ${(e as Error).message}`);
      return null;
    });
    if (drivers) live.set(product.id, drivers);
  }
  const gone = recorded.filter(([, w]) => live.has(w.product!) && !standsFor(live.get(w.product!)!, w));
  for (const [, w] of gone) await deleteSetting(stateKey(w.product!, w.environmentHost!)).catch(() => {});
  await clearWritten(gone, "ended copies' driver tokens");
}

/** Write a copy's token the moment it has deployed, so its holder is signed in on its first request. */
export async function driveCopy(productId: string, now = Date.now()): Promise<void> {
  const product = await getProduct(productId);
  if (product) await refreshCopyTokensOf(product, now, true);
}
