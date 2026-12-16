import { createPrivateKey, createPublicKey, createSign, createVerify, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CELLS_ROOT } from "../repo-path";
import type { RunGateway } from "../cells/types";

/**
 * A session's proxy token for its cell's egress gateway (AFK-1000).
 *
 * The hub signs it at the session's boot, and the gateway checks the
 * signature against this hub's public key (in its orders), so the gateway
 * holds no list of live tokens and a new session's token works the moment
 * it is minted. It names the session, its client, its product and its job:
 * the gateway routes and injects by those, and logs them on every request.
 *
 *   afkgw1.<session>.<client>.<product or ->.<job>.<issued>.<expiry>.<ECDSA P-256 signature, hex>
 *   afkgw2.<session>.<client>.<product or ->.<job>.<account>.<issued>.<expiry>.<signature>
 *
 * The second also names the Claude account the session was spawned on
 * (AFK-2758), under the signature, so its model calls go out through that
 * account's own slot and no session can name another's. Only a cell whose
 * gateway says it routes by account (`accountSlots`) is handed one: an older
 * gateway refuses it. A first-version token reaches its client's one slot.
 *
 * A pod is given it as its proxy URL's password and, for the model listener,
 * as its API key or bearer, in place of its Claude credential. A suspended
 * or ended session's tokens are revoked by time (`revocations.ts`), so the
 * fresh token a resumed session boots with still works.
 */

export const GATEWAY_TOKEN_PREFIX = "afkgw1.";
/** A token naming its session's Claude account too (AFK-2758). */
export const GATEWAY_ACCOUNT_TOKEN_PREFIX = "afkgw2.";
/**
 * The job an eval pod's token names (AFK-4320): minted for the Do's own
 * session and account, so the model listener injects that session's
 * credential, while the proxy holds it to afk's base list and its account's
 * model host and keeps it off the hub, the cell and private addresses
 * (`cell-agent/gateway.mts`, `evalVariant` in orders.ts).
 */
export const EVAL_JOB = "eval";
/** A journey replay's pod on a staging place (AFK-6584), whose variant puts that place's driver token in. */
export const REPLAY_JOB = "replay";
/** How the gateway names a session's own variant (AFK-3726) among its product's jobs: this, then the session's id. */
export const SESSION_PLAN = "@";
/** Long enough for any one boot of a session: a resume boots with a fresh one. */
export const GATEWAY_TOKEN_TTL_S = 14 * 24 * 3600;

export interface GatewayIdentity {
  session: string;
  client: string;
  product: string | null;
  job: string;
  /** The Claude account its model calls go out on (AFK-2758): absent from a first-version token, and from a run's, which reaches no model. */
  account?: string;
}

const g = globalThis as unknown as { __afkGatewayKey?: KeyObject };

function keyFile(): string {
  return path.join(/*turbopackIgnore: true*/ CELLS_ROOT, "gateway-token.pem");
}

/**
 * Makes the key where it is missing and keeps it for {@link signingKey},
 * through `node:fs/promises`: a server calls it at boot, before it leads,
 * since `CELLS_ROOT` is on a hub's shared volume (AFK-14253). A load that
 * fails keeps nothing, so the next call tries again.
 */
export async function loadGatewayKey(): Promise<void> {
  if (g.__afkGatewayKey) return;
  const file = keyFile();
  let pem = await readFile(/*turbopackIgnore: true*/ file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (pem === null) {
    await mkdir(CELLS_ROOT, { recursive: true, mode: 0o700 });
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    try {
      await writeFile(file, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    pem = await readFile(/*turbopackIgnore: true*/ file);
  }
  g.__afkGatewayKey = createPrivateKey(pem);
}

/** The key {@link loadGatewayKey} kept, or, in a process that never loaded it (a script, a test), read or made here. */
function signingKey(): KeyObject {
  if (g.__afkGatewayKey) return g.__afkGatewayKey;
  const file = keyFile();
  if (!existsSync(/*turbopackIgnore: true*/ file)) {
    mkdirSync(CELLS_ROOT, { recursive: true, mode: 0o700 });
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    try {
      writeFileSync(file, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  g.__afkGatewayKey = createPrivateKey(readFileSync(/*turbopackIgnore: true*/ file));
  return g.__afkGatewayKey;
}

/**
 * Sign a token's body with this hub's gateway key. Each kind of token signs
 * its own prefix as part of its body, and each verifier reads only its own
 * prefix, so one kind is never taken as another (AFK-1367: `afkenv1.`).
 */
export function signWithGatewayKey(body: string): string {
  return createSign("sha256").update(body).sign(signingKey()).toString("hex");
}

/** The public half, PEM: what each gateway checks tokens against. Not a secret. */
export function gatewayPublicKey(): string {
  return createPublicKey(signingKey()).export({ type: "spki", format: "pem" }).toString();
}

const field = (v: string, re: RegExp, what: string) => {
  if (!re.test(v)) throw new Error(`a gateway token's ${what} must match ${re}: got "${v}"`);
  return v;
};

/** A job as a token carries it: lowercase letters, digits, `_` and `-`. */
export function tokenJob(job: string): string {
  return job.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40) || "session";
}

/**
 * A token for `id`, good for `ttlS` seconds: a session's for any one boot; a
 * lander's check's or a toolchain build's (AFK-1457) for that run's own
 * timeout and the waits around it, so a slow run isn't cut off halfway.
 */
export function mintGatewayToken(id: GatewayIdentity, now = Date.now(), ttlS = GATEWAY_TOKEN_TTL_S): string {
  if (!(ttlS > 0 && ttlS <= GATEWAY_TOKEN_TTL_S)) throw new Error(`a gateway token lives between a second and ${GATEWAY_TOKEN_TTL_S} seconds: got ${ttlS}`);
  const iat = Math.floor(now / 1000);
  const body = [
    id.account ? "afkgw2" : "afkgw1",
    field(id.session, /^[A-Za-z0-9-]{1,64}$/, "session"),
    field(id.client, /^[A-Za-z0-9-]{1,64}$/, "client"),
    field(id.product ?? "-", /^[A-Za-z0-9-]{1,64}$/, "product"),
    tokenJob(id.job),
    ...(id.account ? [field(id.account, /^[A-Za-z0-9-]{1,64}$/, "account")] : []),
    String(iat),
    String(iat + Math.ceil(ttlS)),
  ].join(".");
  return `${body}.${signWithGatewayKey(body)}`;
}

/** A token's identity, where its signature is this hub's and it is unexpired; null otherwise. The gateway's check, in TypeScript. */
export function readGatewayToken(token: string, now = Date.now()): (GatewayIdentity & { issued: number; expires: number }) | null {
  const m = /^(afkgw[12]\.([A-Za-z0-9-]+)\.([A-Za-z0-9-]+)\.([A-Za-z0-9-]+)\.([a-z0-9_-]+)(?:\.([A-Za-z0-9-]+))?\.(\d+)\.(\d+))\.([0-9a-f]+)$/.exec(token);
  if (!m) return null;
  const [, body, session, client, product, job, account, issued, expires, sig] = m;
  // A first-version token names no account, and a second always does.
  if (body.startsWith("afkgw1.") === (account !== undefined)) return null;
  if (Number(expires) <= Math.floor(now / 1000)) return null;
  if (!createVerify("sha256").update(body).verify(createPublicKey(signingKey()), Buffer.from(sig, "hex"))) return null;
  return { session, client, product: product === "-" ? null : product, job, ...(account ? { account } : {}), issued: Number(issued), expires: Number(expires) };
}

/** How long a run's gateway token for a run of `ttlMs` lives: an hour past it, at most a token's longest life. */
export function runGatewayLifeMs(ttlMs: number): number {
  return Math.min(GATEWAY_TOKEN_TTL_S, Math.ceil(ttlMs / 1000) + 3_600) * 1000;
}

/**
 * A check run's or a toolchain build's own gateway token (AFK-1457), which
 * its pod, and the RUN steps of the images built for it, leave the cell
 * with; or a Do's own environment's, for its build and its pods (AFK-1562). The gateway logs every request under `runId`, as it logs a
 * session's. It lives as long as the run may, its own deadline and the
 * waits around it, so a slow run is never cut off halfway, and no longer.
 */
export function runGateway(o: { job: "check" | "build" | "environment" | typeof REPLAY_JOB; runId: string; clientId: string; productId: string; ttlMs: number }): RunGateway {
  const ttlS = runGatewayLifeMs(o.ttlMs) / 1000;
  return { id: o.runId, token: mintGatewayToken({ session: o.runId, client: o.clientId, product: o.productId, job: o.job }, Date.now(), ttlS) };
}

/**
 * An eval pod's gateway token (AFK-4320): the Do's own session, client,
 * product and account, under job `eval`, living exactly as long as the eval's
 * run may and no longer (the Security standard's *A privileged eval pod under
 * Kata*). The gateway logs the pod's requests under the session, as its own,
 * and checks it against the eval's own revocation (AFK-7672), so it outlives
 * its Do's suspension. `now` is its issue, which the run's end revokes at.
 */
export function evalGateway(o: { sessionId: string; clientId: string; productId: string; account?: string; ttlMs: number; now?: number }): RunGateway {
  const ttlS = Math.min(GATEWAY_TOKEN_TTL_S, Math.ceil(o.ttlMs / 1000));
  const id = { session: o.sessionId, client: o.clientId, product: o.productId, job: EVAL_JOB, ...(o.account ? { account: o.account } : {}) };
  return { id: o.sessionId, token: mintGatewayToken(id, o.now ?? Date.now(), ttlS) };
}
