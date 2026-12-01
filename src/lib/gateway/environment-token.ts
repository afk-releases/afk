import { createPublicKey } from "node:crypto";
import { listEgressEntries } from "../store/bound/egress";
import { getProduct } from "../store/bound/products";
import { deleteSetting, getSetting, setSettingQuietly } from "../store/bound/settings";
import type { Product } from "../domain/products";
import { cellHost, placeOfClientNow } from "../environments/place";
import { ENVIRONMENT_BINDING } from "./allow-list";
import { boundEnvironmentHosts, clearWritten, environmentCredentialKey, environmentCredentialRemote, environmentDriverStands, holdingSlots, recordWritten, writtenCredentials } from "./written";
import { gatewayPublicKey, signWithGatewayKey } from "./token";
import { gatewayWritable, writeForClient } from "./writer";
import { log } from "../log";

/**
 * An environment's driver token (AFK-1367): how a product's Dos reach its
 * environment's board in a cell, afk-integration on a hub, which signs
 * people in with the AFK's identity provider and so admits no session.
 *
 *   afkenv1.<the environment's host>.<issued>.<expiry>.<ECDSA P-256 signature, hex>
 *
 * - **The hub signs it** with its gateway token key, under a prefix of its
 *   own that the signature covers, so it is never read as a session's
 *   `afkgw1.` token, nor one of those as this. One per environment host,
 *   minted again by the egress sweep well before its day runs out.
 * - **The environment checks it** with the hub's public half, which the hub
 *   hands its deploy as `${hub.environment-key}`, and takes it only for its
 *   own host (`environment-driver.ts`, `sign-in.ts`). So no secret is shared, and none crosses.
 * - **The gateway puts it in.** A product's allow-list entry for its
 *   environment's host, inspected, binds {@link ENVIRONMENT_BINDING}; once
 *   the entry is approved, the hub writes the token for its client's
 *   cells as it writes Reading CI's (`ci-token.ts`). A session never holds
 *   it, and a research session's variant never carries it.
 */

import { randomUUID } from "node:crypto";
import { ENVIRONMENT_JOIN_TTL_S, ENVIRONMENT_TOKEN_TTL_S, PROOF_KIND, REPLAY_COPY_PREFIX, REPLAY_COPY_TTL_S, SEALED_KINDS, STEPS_KIND, type SealedKind, STEPS_REF } from "./environment-driver";

export { ENVIRONMENT_JOIN_PREFIX, ENVIRONMENT_TOKEN_PREFIX, ENVIRONMENT_TOKEN_TTL_S, PROOF_KIND, STEPS_KIND, readEnvironmentJoinCode, readEnvironmentToken } from "./environment-driver";
/** Minted again once it is this old, so a cell's copy is fresh long before it expires. */
const REFRESH_MS = 6 * 3600_000;
/**
 * A pinned copy's token lives hours, not a day (AFK-3726, the Security
 * standard's *The Do's reach*): two, minted again after one, so one never
 * outlives its copy by more than that.
 */
export const COPY_TOKEN_TTL_S = 2 * 3600;
const COPY_REFRESH_MS = 3600_000;

/** The environments whose hosts a binding may name: those `.afk/environment.yaml` declares. */
const ENVIRONMENTS = ["integration"] as const;

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/**
 * An environment's driver token for `host`; of `kind` a proof's read-only
 * one (AFK-6794, {@link PROOF_KIND}) or a proof's steps (AFK-7224, {@link STEPS_KIND}),
 * the steps carrying `sessionRef`, the leasing session's ref, where given (AFK-9601).
 */
export function mintEnvironmentToken(host: string, now = Date.now(), ttlS = ENVIRONMENT_TOKEN_TTL_S, kind?: typeof PROOF_KIND | typeof STEPS_KIND, sessionRef?: string): string {
  if (!HOST.test(host)) throw new Error(`an environment token's host must be a host name: got "${host}"`);
  if (!(ttlS > 0 && ttlS <= ENVIRONMENT_TOKEN_TTL_S)) throw new Error(`an environment token lives between a second and ${ENVIRONMENT_TOKEN_TTL_S} seconds: got ${ttlS}`);
  // The leasing session's ref (AFK-9601) rides on a proof's steps alone.
  if (sessionRef !== undefined && (kind !== STEPS_KIND || !STEPS_REF.test(sessionRef))) throw new Error(`a session's ref rides on a proof's steps alone, as a todo's ref: got "${sessionRef}"`);
  const iat = Math.floor(now / 1000);
  const body = `afkenv1.${host}.${iat}.${iat + ttlS}${kind ? `.${kind}` : ""}${sessionRef ? `.${sessionRef}` : ""}`;
  return `${body}.${signWithGatewayKey(body)}`;
}

/**
 * A Mac join code for one environment of this hub's (AFK-1683): a new Mac's
 * id, the environment's host and an hour, signed as its driver tokens are,
 * so a branch's agent in a VM joins a Do's own environment and no other
 * board. On Laurence's card, 25 Oct 2026: one environment, one use, an hour.
 */
export function mintEnvironmentJoinCode(host: string, now = Date.now()): { code: string; macId: string; expiresAt: string } {
  if (!HOST.test(host)) throw new Error(`a join code's host must be a host name: got "${host}"`);
  const macId = randomUUID();
  const expires = Math.floor(now / 1000) + ENVIRONMENT_JOIN_TTL_S;
  const body = `afkenvmac1.${host}.${macId}.${expires}`;
  return { code: `${body}.${signWithGatewayKey(body)}`, macId, expiresAt: new Date(expires * 1000).toISOString() };
}

/**
 * A replay copy's seal for one staging host (AFK-10787,
 * `readReplayCopySeal`): the digest of text `copy_for_replay` vetted, named
 * as a todo's copy or afk's Verification standard (AFK-11905), signed for
 * two hours, so that board takes exactly that text as that.
 */
export function mintReplayCopySeal(host: string, what: SealedKind, sha256: string, now = Date.now()): string {
  if (!HOST.test(host)) throw new Error(`a replay copy's seal names a host: got "${host}"`);
  if (!SEALED_KINDS.includes(what)) throw new Error(`a replay copy's seal names what it seals: got "${what}"`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("a replay copy's seal names a sha256, in hex");
  const iat = Math.floor(now / 1000);
  const body = `${REPLAY_COPY_PREFIX}${host}.${iat}.${iat + REPLAY_COPY_TTL_S}.${what}.${sha256}`;
  return `${body}.${signWithGatewayKey(body)}`;
}

/** The hub's public key as an environment is handed it: the DER's base64, one line, so Helm's `--set` takes it whole. */
export function environmentKey(): string {
  return createPublicKey(gatewayPublicKey()).export({ type: "spki", format: "der" }).toString("base64");
}

/**
 * The environment of `product` that `host` is, where the product's client
 * is served by a cell; null for any other host, and everywhere on a Mac.
 * What an entry binding {@link ENVIRONMENT_BINDING} must name.
 */
export async function environmentOfHost(product: Pick<Product, "clientId" | "slug">, host: string): Promise<string | null> {
  const place = await placeOfClientNow(product.clientId);
  if (place.kind !== "cell") return null;
  return ENVIRONMENTS.find((env) => cellHost(place.environments, product.slug, env) === host) ?? null;
}

export const stateKey = (productId: string, host: string) => `egress-env-state:${productId}:${host}`;

/** When a product's driver token for a host was last written, or why it couldn't be. */
export interface EnvironmentTokenState {
  at: string;
  expiresAt: string | null;
  error: string | null;
}

export async function environmentTokenState(productId: string, host: string): Promise<EnvironmentTokenState | null> {
  try {
    return JSON.parse((await getSetting(stateKey(productId, host))) ?? "null") as EnvironmentTokenState | null;
  } catch {
    return null;
  }
}

/**
 * Mint and write a product's driver token for one host, where it is due.
 * With `holder`, the host is a pinned copy's that session holds (AFK-3726,
 * `copy-driver.ts`, which names it), or a staging place's whose replays
 * alone it is for (AFK-6584, `staging-driver.ts`), and the record says so,
 * so the orders put it in for that session, or those replays, alone. Either
 * lives hours, not a day.
 */
export async function refreshEnvironmentToken(
  productId: string,
  host: string,
  now = Date.now(),
  force = false,
  holder?: { session: string } | { replay: string },
): Promise<EnvironmentTokenState | null> {
  const prior = await environmentTokenState(productId, host);
  if (!force && prior && !prior.error && now - Date.parse(prior.at) < (holder ? COPY_REFRESH_MS : REFRESH_MS)) return prior;
  const ttlS = holder ? COPY_TOKEN_TTL_S : ENVIRONMENT_TOKEN_TTL_S;
  const product = await getProduct(productId);
  if (!product) return null;
  const at = new Date(now).toISOString();
  let state: EnvironmentTokenState;
  try {
    if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway puts the token in");
    if (!holder && !(await environmentOfHost(product, host))) throw new Error(`${host} is none of ${product.name}'s environments in its cell`);
    const token = mintEnvironmentToken(host, now, ttlS);
    const key = environmentCredentialKey(product.clientId, productId, host);
    const remoteKey = environmentCredentialRemote(product.clientId, productId, host);
    // The slot claimed across its write and its record (AFK-9370), so a clear of it lands wholly before or after.
    await holdingSlots([{ client: product.clientId, path: remoteKey }], async () => {
      await writeForClient(product.clientId, [{ path: remoteKey, key, data: { value: `Bearer ${token}` } }]);
      await recordWritten(key, { client: product.clientId, remoteKey, property: "value", product: productId, environmentHost: host, ...(holder ?? {}) });
    });
    state = { at, expiresAt: new Date((Math.floor(now / 1000) + ttlS) * 1000).toISOString(), error: null };
  } catch (e) {
    state = { at, expiresAt: prior?.expiresAt ?? null, error: (e as Error).message };
  }
  await setSettingQuietly(stateKey(productId, host), JSON.stringify(state));
  return state;
}

/**
 * Every allow-list entry binding an environment's token, each where it is
 * due; and every driver token no entry binds any more written empty and
 * forgotten with its state (AFK-10500), so an entry added again is minted at
 * once rather than when the last state would have come due.
 */
export async function refreshEnvironmentTokens(now = Date.now()): Promise<void> {
  const entries = await listEgressEntries();
  for (const e of entries) {
    if (!(e.inject ?? []).some((b) => b.credential === ENVIRONMENT_BINDING)) continue;
    await refreshEnvironmentToken(e.productId, e.host, now).catch((err) => log.warn("gateway", `${e.host}'s driver token: ${(err as Error).message}`));
  }
  const bound = boundEnvironmentHosts(entries);
  const unbound = Object.entries(await writtenCredentials()).filter(([key, w]) => !environmentDriverStands(bound, key, w));
  for (const [, w] of unbound) await deleteSetting(stateKey(w.product!, w.environmentHost!)).catch(() => {});
  await clearWritten(unbound, "driver tokens no allow-list entry binds");
}
