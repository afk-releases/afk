import type { Product } from "../domain/products";
import type { EgressEntry } from "../cells/types";
import { isPlatformProduct } from "../history/reach";
import { listProducts } from "../store/bound/products";
import { fixtureWriterInstall, fixtureWriterToken, readFixtureWriterReady, revokeFixtureWriterToken, type FixtureWriterSecret } from "../connections/github-fixture-writer";
import { stagingDriversOf, type StagingDriver } from "./staging-driver";
import { clearWritten, fixtureWriterCredentialKey, fixtureWriterCredentialRemote, holdingSlots, recordWritten, same, writtenCredentials, type Written } from "./written";
import { writeForClient } from "./writer";
import { log } from "../log";

/**
 * The fixture writer's part of a proof's steps lease (AFK-9602, the Security
 * standard's *Staging, promotion and rollback*): while a Do holds a proof's
 * steps (`proof-driver.ts`), its own gateway variant holds one inspected
 * api.github.com entry carrying the fixture writer App's installation token
 * (`connections/github-fixture-writer.ts`).
 *
 * - **Its rules** take the token on `^/repos/<org>/[^/]+(?:/.*)?$`, any method,
 *   and pass every other path bare for GET and HEAD alone, as the base list
 *   lets api.github.com through without it. Anything else is refused.
 * - **It stands alone for api.github.com** in that variant, in place of the
 *   product's Reading CI entry or any allow-list entry for the host, so
 *   Reading CI lapses for that session while the lease stands (`orders.ts`),
 *   on a cell whose gateway takes no key by rule. Where it does (AFK-9815),
 *   its rules join theirs and a read use's in one entry, its own first
 *   (`read-entries.ts`), and Reading CI keeps working beside it.
 * - **The token** is minted at the lease for the App's installation on its
 *   owner organization, read fresh from GitHub, and minted again every 30
 *   minutes by the egress sweep while the lease stands. It is recorded with
 *   the lease's own target, host and second, so it lapses, is revoked and
 *   ends with the lease, and is written empty then. Each mint, the lease's
 *   and every one after, is logged against the session, the lease's target
 *   and the organization (the Security standard's *afk's fixture writer App*).
 *   One minted again for a lease that ended or was renewed while GitHub
 *   answered is written nowhere: it is logged the same way, as dropped, and
 *   revoked at GitHub, best effort (AFK-9989).
 * - **No App, or none installed on its owner**, and the lease gives the
 *   steps alone, saying so.
 *
 * The session never holds the token.
 */

export const FIXTURE_WRITER_HOST = "api.github.com";

/** How often a standing lease's token is minted again: it lives an hour. */
export const FIXTURE_WRITER_REFRESH_MS = 30 * 60_000;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The paths the token goes in on: the organization's repositories and everything under them. */
export function fixtureWriterPath(org: string): string {
  return `^/repos/${escapeRe(org)}/[^/]+(?:/.*)?$`;
}

/** The session's api.github.com entry while its steps lease stands. */
export function fixtureWriterEntry(org: string, credential: string): EgressEntry {
  return {
    host: FIXTURE_WRITER_HOST,
    mode: "inspect",
    rules: [
      { methods: [], path: fixtureWriterPath(org) },
      { methods: ["GET", "HEAD"], bare: true },
    ],
    inject: [{ header: "authorization", credential }],
  };
}

/** Whether this hub leases a proof's steps: afk's own product has a staging place whose URL a cell serving it reaches. */
export async function leasesProofSteps(): Promise<boolean> {
  const afk = (await listProducts()).find(isPlatformProduct);
  return !!afk && (await stagingDriversOf(afk)).length > 0;
}

/** Every fixture writer record `sessionId` holds on `product`. */
async function recordsOf(product: Pick<Product, "id">, sessionId: string): Promise<[string, Written][]> {
  return Object.entries(await writtenCredentials()).filter(([, w]) => w.fixtureWriter && w.session === sessionId && w.product === product.id);
}

/** End `sessionId`'s fixture writer token on `product`, written empty: a new lease, a read lease in its place, or none. */
export async function endFixtureWriter(product: Pick<Product, "id">, sessionId: string): Promise<void> {
  await clearWritten(await recordsOf(product, sessionId), `session ${sessionId}'s fixture writer token`);
}

/** Mint the App's token for its owner's installation, read fresh from GitHub; why not, where it can't. */
async function mint(app: FixtureWriterSecret): Promise<{ token: string } | { not: string }> {
  const reading = await fixtureWriterInstall(app, { fresh: true });
  if (!reading.installed) return { not: reading.error ?? `afk's fixture writer App isn't installed on ${app.owner}` };
  try {
    return { token: (await fixtureWriterToken(app, reading.installed)).token };
  } catch (e) {
    return { not: (e as Error).message };
  }
}

async function write(product: Pick<Product, "clientId" | "id">, key: string, w: Written, token: string): Promise<void> {
  await writeForClient(product.clientId, [{ path: w.remoteKey, key, data: { value: `Bearer ${token}` } }]);
}

/**
 * Give `sessionId`'s new steps lease on `place`, leased at `leasedAt`, the
 * fixture writer's token, any it held before written empty first. What the
 * lease reaches on GitHub, as the session is told it.
 */
export async function leaseFixtureWriter(product: Pick<Product, "id" | "clientId">, sessionId: string, place: StagingDriver, leasedAt: number, now = Date.now()): Promise<string> {
  await endFixtureWriter(product, sessionId);
  const app = await readFixtureWriterReady();
  if (!app) return "No GitHub write: this hub has no fixture writer App, so the lease gives the steps alone.";
  const minted = await mint(app);
  if ("not" in minted) return `No GitHub write: ${minted.not}, so the lease gives the steps alone.`;
  const key = fixtureWriterCredentialKey(product.clientId, product.id, sessionId, leasedAt);
  const remoteKey = fixtureWriterCredentialRemote(product.clientId, product.id, sessionId);
  const w: Written = {
    client: product.clientId,
    remoteKey,
    property: "value",
    product: product.id,
    environmentHost: place.host,
    session: sessionId,
    proof: place.target,
    leasedAt,
    steps: true,
    fixtureWriter: app.owner,
    tokenAt: now,
  };
  await holdingSlots([{ client: product.clientId, path: remoteKey }], async () => {
    await write(product, key, w, minted.token);
    await recordWritten(key, w);
  });
  log.info("gateway", `fixture writer token minted for session ${sessionId}'s steps lease on ${place.target}: writes ${app.owner} on GitHub`);
  return `GitHub: api.github.com takes afk's fixture writer App's token on /repos/${app.owner}/… for any method, while the lease stands.`;
}

/**
 * Every fixture writer token whose lease still stands, minted again once it
 * is 30 minutes old; one GitHub no longer mints for is written empty and
 * forgotten. The egress sweep's, after lapsed leases are forgotten.
 */
export async function refreshFixtureWriterTokens(now = Date.now()): Promise<void> {
  const due = Object.entries(await writtenCredentials()).filter(([, w]) => w.fixtureWriter && now - (w.tokenAt ?? 0) >= FIXTURE_WRITER_REFRESH_MS);
  if (due.length === 0) return;
  const app = await readFixtureWriterReady();
  for (const [key, w] of due) {
    const minted = app && app.owner === w.fixtureWriter ? await mint(app) : { not: "afk's fixture writer App is gone or owned elsewhere" };
    if ("not" in minted) {
      log.warn("gateway", `session ${w.session}'s fixture writer token: ${minted.not}`);
      await clearWritten([[key, w]], `session ${w.session}'s fixture writer token`);
      continue;
    }
    const written = await holdingSlots([{ client: w.client, path: w.remoteKey }], async () => {
      // The lease may have ended or been renewed while GitHub answered.
      if (!same((await writtenCredentials())[key], w)) return false;
      const next = { ...w, tokenAt: now };
      await write({ clientId: w.client, id: w.product! }, key, next, minted.token);
      await recordWritten(key, next);
      log.info("gateway", `fixture writer token minted again for session ${w.session}'s steps lease on ${w.proof}: writes ${w.fixtureWriter} on GitHub`);
      return true;
    });
    if (written) continue;
    // Nothing holds it but this process: revoked outside the slots, so GitHub's answer holds no write up.
    const notRevoked = await revokeFixtureWriterToken(minted.token);
    log.warn(
      "gateway",
      `fixture writer token minted again for session ${w.session}'s steps lease on ${w.proof} and dropped, since the lease ended or was renewed while GitHub answered: ` +
        (notRevoked ? `not revoked (${notRevoked}), so it reaches ${w.fixtureWriter} on GitHub until it expires` : `revoked at GitHub, so it reaches nothing on ${w.fixtureWriter}`),
    );
  }
}
