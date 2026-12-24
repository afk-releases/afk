import type { Product } from "../domain/products";
import { awaitGatewayRoute, GATEWAY_WAIT_MS } from "../cells/ask";
import { gatewayCarries, type RouteNeed } from "../cells/gateway-applied";
import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { getSession } from "../store/bound/sessions";
import { getTodo } from "../store/bound/products";
import { STEPS_REF } from "./environment-driver";
import { isPlatformProduct } from "../history/reach";
import { onHub } from "../hub";
import { COPY_TOKEN_TTL_S, PROOF_KIND, STEPS_KIND, mintEnvironmentToken } from "./environment-token";
import { gatewayRevocations } from "./revocations";
import { endFixtureWriter, leaseFixtureWriter } from "./fixture-writer";
import { stagingDriversOf, type StagingDriver } from "./staging-driver";
import { SESSION_PLAN } from "./token";
import { gatewayWritable, writeForClient } from "./writer";
import { clearWritten, forgetWritten, holdingSlots, proofCredentialKey, proofCredentialRemote, recordWritten, writtenCredentials, type Written } from "./written";
import { log } from "../log";

/**
 * A proof's read-only driver (AFK-6794, the Security standard's *Staging,
 * promotion and rollback*): how a Do on afk's own product reads what a
 * proof made on a staging hub's board, with no person and no credential of
 * its own.
 *
 * - **The Do leases it** with `staging_reads`, which refuses every other job
 *   and every other product, bar afk's UX manager and a UX pass on afk, which
 *   lease its reads alone to walk the board (AFK-10329). The hub mints a `proof` kind of the replay's
 *   `afkenv1` token for the staging place's host, worked out from the
 *   product's own chains (`stagingDriversOf`), never from the caller, for two
 *   hours, and writes it for the client's cells under a key of that session's.
 * - **The gateway puts it in for that session alone**: the orders give the
 *   session a variant of its own, as a pinned copy's holder gets one
 *   (`copy-driver.ts`), naming the host, inspected, GET and HEAD alone, with
 *   the token in `authorization`. No allow-list entry names it.
 * - **It lapses** `LAPSE_LEAD_S` short of two hours after it was leased (its
 *   token's own two hours), so a gateway that takes as long as a lease's end
 *   waits for has stopped putting it in by the `expiresAt` the session is
 *   told (AFK-10400), or once the session's pod
 *   leaves Running, whose gateway tokens are revoked then (`cells/sessions.ts`):
 *   a lease older than the session's last revocation stands no more, so a
 *   revived session leases again. The egress sweep forgets what has lapsed.
 * - **The staging hub reads it as a machine at Member** that reads alone
 *   (`driverReaches` in `sign-in.ts`), and its token as a proof's
 *   (`readEnvironmentToken`). A board older than the kind refuses it.
 *
 * A proof's steps (AFK-7224) are the same lease of another kind, leased with
 * `staging_steps`: the token says `steps`, the gateway puts it in for any
 * method, and the staging hub reads it as Admin of its fixture clients,
 * short of what stays a person's (`STEPS_NEVER` in `sign-in.ts`). A session
 * holds one lease at a time, so leasing one kind ends the other. The steps
 * token carries the leasing session's ref, read from the hub's own store
 * (AFK-9601), so where the staging board has Proof session, its fixture
 * identity, the steps answer its fixture items as Proof session, each press
 * recorded there with that ref.
 *
 * - **A proof's steps write the GitHub fixture organization** (AFK-9602,
 *   `fixture-writer.ts`): the steps lease also gives the session one
 *   api.github.com entry with the fixture writer App's token, which stands,
 *   lapses and ends with the lease. A read lease ends it.
 *
 * - **It is answered once the gateway carries it** (AFK-7658): each lease is
 *   written under a key of its own, and the lease waits, as a session's start
 *   does (AFK-2972), until every Ready replica of the cell's gateway serves
 *   orders sent since, with that key's file open. Until then a replica
 *   refuses the session's first requests, with a 503 on the CONNECT while the
 *   credential syncs or a 403 under the rules of the lease it replaced.
 * - **Its end is answered once the gateway stops putting it in** (AFK-10400):
 *   the end writes its slots empty and forgets it, so orders built since name
 *   it no more, and waits until every Ready replica serves orders sent since,
 *   as the lease waits. Until then a replica still on older orders puts the
 *   tokens in, for the minute or two its kubelet takes to sync its volumes.
 *   A read lease in place of the steps waits the same way, its wait begun
 *   once the fixture writer's token is written empty.
 *
 * The session never holds the token.
 */

/**
 * How long before its token's own two hours a lease lapses (AFK-10400): the
 * orders stop naming it then, and the most an end waits for every replica of
 * the gateway to stop putting it in, so by the lapse the session was told
 * of none does. A literal, as `GATEWAY_WAIT_MS` in seconds, so loading this
 * module reads nothing of `../cells/ask`, which many suites mock whole; a test
 * holds the two equal.
 */
export const LAPSE_LEAD_S = 300;

/** The second a lease leased at `leasedAt` lapses at. */
const lapsesAt = (leasedAt: number) => leasedAt + COPY_TOKEN_TTL_S - LAPSE_LEAD_S;

/** What a Do's lease answers: the board it reads, its URL and when the lease lapses. */
export interface ProofLease {
  target: string;
  /** `reads` (GET and HEAD alone) or `steps`. */
  kind: "reads" | "steps";
  host: string;
  url: string;
  expiresAt: string;
  /** What the cell's gateway still waited on when the wait gave up, where it did: its replicas may refuse requests until it lands. */
  waitingOn?: string[];
  /** A steps lease's: what it reaches on GitHub, or why it reaches nothing there (AFK-9602). */
  github?: string;
}

/**
 * Lease `sessionId` a proof's driver for `product`'s staging place, `target`
 * where it names one; the caller has checked the session may lease it
 * (`afkReader` in `tools/staging-reads.ts`), a steps lease a Do's alone.
 * Leasing again mints a fresh one, so a lease is renewed by asking again.
 * With `steps`, a proof's steps (AFK-7224) in place of its reads. It answers
 * once every replica of the cell's gateway carries the lease, or `waitMs`
 * has passed (AFK-7658).
 */
export async function leaseProofDriver(
  product: Pick<Product, "id" | "clientId" | "slug" | "name">,
  sessionId: string,
  target?: string,
  now = Date.now(),
  steps = false,
  waitMs = GATEWAY_WAIT_MS,
): Promise<ProofLease> {
  if (!onHub()) throw new Error("a proof's driver is leased on a hub, whose cells' gateways put it in");
  if (!isPlatformProduct(product)) throw new Error(`a proof driver reads afk's own staging board, and ${product.name} is not afk`);
  if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway puts the token in");
  const places = await stagingDriversOf(product);
  const place = target ? places.find((d) => d.target === target) : places[0];
  if (!place) {
    const named = places.map((d) => d.target).join(", ");
    throw new Error(target ? `${target} is none of ${product.name}'s staging places${named ? ` (${named})` : ""}` : `${product.name} has no staging place whose URL a cell serving it reaches`);
  }
  const leasedAt = Math.floor(now / 1000);
  // A proof's steps carry the leasing session's ref (AFK-9601), read from the hub's own record, never the caller's.
  const ref = steps ? await leasingRef(sessionId) : undefined;
  const token = mintEnvironmentToken(place.host, now, COPY_TOKEN_TTL_S, steps ? STEPS_KIND : PROOF_KIND, ref);
  const key = proofCredentialKey(product.clientId, product.id, sessionId, leasedAt);
  const remoteKey = proofCredentialRemote(product.clientId, product.id, sessionId);
  // The session's path claimed from the write to the record (AFK-9370), so a clear of the lease before lands wholly before or after.
  await holdingSlots([{ client: product.clientId, path: remoteKey }], async () => {
    await writeForClient(product.clientId, [{ path: remoteKey, key, data: { value: `Bearer ${token}` } }]);
    // The lease it replaces goes first, so no orders name two for the session. Forgotten alone: the new lease's token is
    // at the same path now (`proofCredentialRemote`), so writing it empty would blank this one.
    // The fixture writer's token has a path of its own, so it is written empty below rather than forgotten here.
    await forgetWritten((await leaseRecordsOf(product, sessionId)).filter(([k, w]) => k !== key && !w.fixtureWriter).map(([k]) => k));
    await recordWritten(key, { client: product.clientId, remoteKey, property: "value", product: product.id, environmentHost: place.host, session: sessionId, proof: place.target, leasedAt, ...(steps ? { steps: true as const } : {}) });
  });
  const github = steps ? await leaseFixtureWriter(product, sessionId, place, leasedAt, now) : (await endFixtureWriter(product, sessionId), undefined);
  const expiresAt = new Date(lapsesAt(leasedAt) * 1000).toISOString();
  log.info("gateway", `session ${sessionId}${ref ? ` (${ref})` : ""} leased a proof's ${steps ? "steps" : "driver"} for ${place.target} (${place.host}) until ${expiresAt}`);
  const waitingOn = await awaitLeaseCarried(product, sessionId, Date.now(), { waitMs, what: "proof lease" });
  return { target: place.target, kind: steps ? "steps" : "reads", host: place.host, url: `https://${place.host}/`, expiresAt, ...(waitingOn ? { waitingOn } : {}), ...(github ? { github } : {}) };
}

/**
 * The ref a proof's steps carry for `sessionId` (AFK-9601): its own, or its
 * todo's for a Do, as the hub's store has it; none where neither reads as
 * a todo's ref, and then the steps stay a machine on staging's board.
 */
async function leasingRef(sessionId: string): Promise<string | undefined> {
  const session = await getSession(sessionId);
  const ref = session?.ref ?? (session?.altitude === "todo" ? (await getTodo(session.attachId))?.ref : null);
  return ref && STEPS_REF.test(ref) ? ref : undefined;
}

/** The route a session's lease is on: its own variant of the product (AFK-3726), as the gateway keys it. */
export function leaseRoute(product: Pick<Product, "id" | "clientId">, sessionId: string): RouteNeed {
  return { client: product.clientId, product: product.id, job: `${SESSION_PLAN}${sessionId}`, account: null };
}

/**
 * Wait until the gateway of the cell serving the product's client carries
 * the session's lease, written before `since` (AFK-7658): a proof's lease or
 * a staging cluster's (AFK-12326), `wait.what` naming which in the log. Null
 * once it does, or where no cell's agent says what its replicas serve;
 * otherwise what it still waited on after `wait.waitMs`.
 */
export async function awaitLeaseCarried(product: Pick<Product, "id" | "clientId">, sessionId: string, since: number, wait: { waitMs: number; what: string }): Promise<string[] | null> {
  const cellId = (await getClient(product.clientId))?.cellId;
  if (!cellId) return null;
  const cellName = (await getCell(cellId))?.name ?? "its cell";
  const need = leaseRoute(product, sessionId);
  await awaitGatewayRoute(cellId, cellName, need, since, undefined, wait.waitMs, undefined, `session ${sessionId}'s ${wait.what}`, "the lease is answered anyway");
  const state = gatewayCarries(cellId, need, since);
  return state && !state.carried ? state.waitingOn : null;
}

async function leaseRecordsOf(product: Pick<Product, "id">, sessionId: string): Promise<[string, Written][]> {
  return Object.entries(await writtenCredentials()).filter(([, w]) => w.proof && w.session === sessionId && w.product === product.id);
}

/** What a lease's end answers: whether there was one, and what the cell's gateway still waited on when the wait gave up, where it did. */
export interface LeaseEnd {
  ended: boolean;
  /** Its replicas may put the lease's tokens in until it lands. */
  waitingOn?: string[];
}

/**
 * End `sessionId`'s lease on `product` now, its token and any fixture
 * writer's written empty, answered once every replica of the cell's gateway
 * serves orders that no longer name it, or `waitMs` has passed (AFK-10400).
 * A refused write keeps the lease, which stands until it lapses, and throws.
 */
export async function endProofLease(product: Pick<Product, "id" | "clientId">, sessionId: string, waitMs = GATEWAY_WAIT_MS): Promise<LeaseEnd> {
  const leases = await leaseRecordsOf(product, sessionId);
  await clearWritten(leases, `session ${sessionId}'s proof lease`);
  if (leases.length === 0) return { ended: false };
  const waitingOn = await awaitLeaseGone(product, sessionId, Date.now(), waitMs);
  return { ended: true, ...(waitingOn ? { waitingOn } : {}) };
}

/**
 * Wait until every Ready replica of the gateway of the cell serving the
 * product's client serves orders sent at or after `since`, which no longer
 * name the session's ended lease (AFK-10400). Null once it does, or where no
 * cell's agent says what its replicas serve; otherwise what it still waited
 * on after `waitMs`.
 */
async function awaitLeaseGone(product: Pick<Product, "clientId">, sessionId: string, since: number, waitMs: number): Promise<string[] | null> {
  const cellId = (await getClient(product.clientId))?.cellId;
  if (!cellId) return null;
  const cellName = (await getCell(cellId))?.name ?? "its cell";
  await awaitGatewayRoute(cellId, cellName, null, since, undefined, waitMs, undefined, `session ${sessionId}'s proof lease's end`, "the end is answered anyway");
  const state = gatewayCarries(cellId, null, since);
  return state && !state.carried ? state.waitingOn : null;
}

/**
 * Whether a written record is a proof's lease that still stands: leased by
 * a session less than `LAPSE_LEAD_S` short of two hours ago, after that
 * session's last revocation, for
 * a staging place that still stands with that host.
 */
export function proofStands(w: Pick<Written, "proof" | "session" | "leasedAt" | "environmentHost">, places: StagingDriver[], revoked: Record<string, number>, now = Date.now()): boolean {
  if (!w.proof || !w.session || !w.leasedAt) return false;
  if (Math.floor(now / 1000) >= lapsesAt(w.leasedAt)) return false;
  if ((revoked[w.session] ?? -1) >= w.leasedAt) return false;
  return places.some((d) => d.target === w.proof && d.host === w.environmentHost);
}

/** Every lease that has lapsed, written empty and forgotten. The egress sweep's. */
export async function forgetLapsedProofLeases(now = Date.now()): Promise<void> {
  const leases = Object.entries(await writtenCredentials()).filter(([, w]) => w.proof && w.product);
  if (leases.length === 0) return;
  const revoked = await gatewayRevocations(now);
  const places = new Map<string, StagingDriver[]>();
  const gone: [string, Written][] = [];
  for (const [key, w] of leases) {
    if (!places.has(w.product!)) places.set(w.product!, await stagingDriversOf({ id: w.product!, clientId: w.client }));
    if (!proofStands(w, places.get(w.product!)!, revoked, now)) gone.push([key, w]);
  }
  await clearWritten(gone, "lapsed proof leases");
}
