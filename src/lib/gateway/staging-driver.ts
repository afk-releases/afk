import { listDeliveryChains } from "../store/bound/chains";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { listProducts } from "../store/bound/products";
import { deleteSetting } from "../store/bound/settings";
import type { Product } from "../domain/products";
import { stagingSteps } from "../delivery/staging";
import { placeOfClientNow } from "../environments/place";
import { onHub } from "../hub";
import { refreshEnvironmentToken, stateKey } from "./environment-token";
import { clearWritten, writtenCredentials, type Written } from "./written";
import { log } from "../log";

/**
 * A staging place's driver (AFK-6584, the Security standard's *Staging,
 * promotion and rollback*): how a journey replay in the product's cell
 * reaches a staging hub's board past its door, with no person.
 *
 * - **The hub mints one per staging place's host**, for each staging step of
 *   the product's chains whose place names a URL, as it does a pinned
 *   copy's: two hours, minted again after one. The staging hub takes it
 *   with this hub's public key, for its own host alone, on its door's
 *   driver route (`deploy/hub/chart/templates/door.yaml`).
 * - **The gateway puts it in for replays alone**: the orders give the
 *   product's `replay` variant, which only a replay's pod's token names, the
 *   place's host, inspected, with the token in `authorization`. No
 *   allow-list entry names it, so no session, check or build reaches it.
 * - **It goes with the place.** A record whose place is no longer a staging
 *   step's, or names no URL, is forgotten by the egress sweep.
 * - **Only an afk hub's place has one** (AFK-11362): a staging place whose
 *   target is a helm target running `deploy/hub/install.sh` (`isHubInstall`),
 *   whose door has the driver route. Any other place is a product's own
 *   server, which reads its own `authorization`: the replay variant tunnels
 *   its host with nothing put in, and no token is minted for it, so a record
 *   minted for one before is forgotten as a place that no longer stands.
 */

/** A staging place a product's replays reach: its target and the host its URL names. */
export interface StagingDriver {
  target: string;
  host: string;
}

/** A staging place a product's replays reach, whether an afk hub (with a driver) or not, and the port its URL names where that isn't 443. */
export interface StagingPlace extends StagingDriver {
  hub: boolean;
  port?: number;
}

/** Every staging place of `product`'s chains its replays reach from its client's cell, hub or not; none off a hub, or where no cell serves it. */
export async function stagingPlacesOf(product: Pick<Product, "id" | "clientId">): Promise<StagingPlace[]> {
  if (!onHub()) return [];
  const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
  const out: StagingPlace[] = [];
  for (const step of stagingSteps(chains, targets)) {
    const at = addressOf(step.staging.spec.place?.url ?? undefined);
    const spec = step.staging.spec;
    if (at) out.push({ target: step.staging.name, ...at, hub: spec.kind === "helm" && installsHub(spec.script) });
  }
  if (out.length === 0) return [];
  return (await placeOfClientNow(product.clientId)).kind === "cell" ? out : [];
}

/** The staging places of `product`'s chains that are afk hubs, whose door takes a driver token; none off a hub, or where no cell serves it. */
export async function stagingDriversOf(product: Pick<Product, "id" | "clientId">): Promise<StagingDriver[]> {
  return (await stagingPlacesOf(product)).filter((p) => p.hub).map(({ target, host }) => ({ target, host }));
}

/**
 * Whether a helm target's script installs an afk hub, read as `isHubInstall`
 * in `delivery/targets.ts` reads it, and held to it by a test: written here
 * so the guardrail file that decides where a driver token goes holds the
 * decision itself.
 */
export const installsHub = (script: string): boolean => script.trim().split(/\s+/)[0] === "deploy/hub/install.sh";

function addressOf(url: string | undefined): { host: string; port?: number } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (!host) return null;
    const port = Number(u.port) || (u.protocol === "http:" ? 80 : 443);
    return port === 443 ? { host } : { host, port };
  } catch {
    return null;
  }
}

/** Whether a written record is a staging place's token whose place still stands as one. */
export function replayStands(drivers: StagingDriver[], w: Pick<Written, "replay" | "environmentHost">): boolean {
  return !!w.replay && drivers.some((d) => d.target === w.replay && d.host === w.environmentHost);
}

/** Mint and write the token of each staging place `product`'s replays reach, where it is due. */
export async function refreshStagingTokensOf(product: Pick<Product, "id" | "clientId">, now = Date.now()): Promise<StagingDriver[]> {
  const drivers = await stagingDriversOf(product);
  for (const d of drivers) {
    const state = await refreshEnvironmentToken(product.id, d.host, now, false, { replay: d.target });
    if (state?.error) log.warn("gateway", `${d.target}'s driver token: ${state.error}`);
  }
  return drivers;
}

/** Every staging place's token where it is due, and every record of a place that no longer stands written empty and forgotten with its state. The egress sweep's. */
export async function refreshStagingTokens(now = Date.now()): Promise<void> {
  const written = await writtenCredentials();
  const recorded = Object.entries(written).filter(([, w]) => w.replay && w.product);
  const live = new Map<string, StagingDriver[]>();
  for (const product of await listProducts()) {
    const drivers = await refreshStagingTokensOf(product, now).catch((e) => {
      log.warn("gateway", `${product.slug}'s staging driver tokens: ${(e as Error).message}`);
      return null;
    });
    if (drivers) live.set(product.id, drivers);
  }
  const gone = recorded.filter(([, w]) => live.has(w.product!) && !replayStands(live.get(w.product!)!, w));
  for (const [, w] of gone) await deleteSetting(stateKey(w.product!, w.environmentHost!)).catch(() => {});
  await clearWritten(gone, "the driver tokens of staging places that no longer stand");
}
