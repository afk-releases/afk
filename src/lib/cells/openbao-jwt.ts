import { createPrivateKey, createPublicKey, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CELLS_ROOT } from "../repo-path";

/**
 * Who a cell's workloads are to the hub's OpenBao (AFK-811).
 *
 * OpenBao's `jwt-cells` mount trusts one public key, this hub's. afk's
 * server signs a JWT for one cell, one client and one purpose, and only for
 * a client that cell serves:
 * - `eso`: External Secrets in one environment's namespace, whose role
 *   reads only `environment/<scope>/clients/<client>/products/<product>/
 *   environments/<env>/*` (AFK-2529), the `product` and `environment`
 *   claims; a JWT without them reads nothing there;
 * - `delivery`: a delivery's copy Job in the client's delivery namespace,
 *   whose role reads `delivery/<scope>/clients/<client>/*`;
 * - `gateway`: the cell's egress gateway's External Secrets (AFK-1000), whose
 *   role reads `gateway/<scope>/clients/<client>/*`: the credentials it
 *   injects for that client's sessions;
 * - `gateway-writer`: afk's server itself (the cell claim `hub`), writing
 *   that path as it dispatches a client's session (`gateway/writer.ts`);
 * - `gateway-pki`: afk's server again, issuing a certificate from the
 *   installation's CA whose subject names the JWT's cell (AFK-2634,
 *   `gateway/roles-anywhere-pki.ts`): the cell whose gateway signs Bedrock
 *   through IAM Roles Anywhere, or `hub` for Check. No cell's agent is ever
 *   minted one (`OPENBAO_ASK` takes only the first three).
 *
 * OpenBao's policies are templated on the `client` and `scope` claims, so
 * sharing a cell never widens what a client reads: the hub, not the cell,
 * says which client a token is. The private key is this hub's alone
 * (`CELLS_ROOT`); the public half is what `deploy/hub/openbao/init.py
 * cells` mounts.
 */

export type CellPurpose = "eso" | "delivery" | "gateway" | "gateway-writer" | "gateway-pki";

/** The one environment an `eso` JWT is for: the product's id, never its slug, and the environment's name. */
export interface CellEnvironmentClaims {
  product: string;
  environment: string;
}

/** How long a minted JWT lasts. The agent fetches a fresh one well before. */
export const CELL_JWT_TTL_S = 24 * 3600;

const ISSUER = "afk-hub-cells";

const g = globalThis as unknown as { __afkCellsJwtKey?: KeyObject };

function keyFiles() {
  return { priv: path.join(/*turbopackIgnore: true*/ CELLS_ROOT, "openbao-jwt.pem"), pub: path.join(/*turbopackIgnore: true*/ CELLS_ROOT, "openbao-jwt.pub.pem") };
}

/**
 * Makes the key where it is missing and keeps it for {@link signingKey},
 * through `node:fs/promises`: a hub's server calls it at boot, since
 * `CELLS_ROOT` is on the replicas' shared volume (AFK-14248).
 */
export async function loadCellsJwtKey(): Promise<void> {
  if (g.__afkCellsJwtKey) return;
  const { priv, pub } = keyFiles();
  const pem = (await readFile(/*turbopackIgnore: true*/ priv).catch(noneWhereMissing)) ?? (await makeKey(priv));
  const key = createPrivateKey(pem);
  await writeFile(pub, createPublicKey(key).export({ type: "spki", format: "pem" }), { mode: 0o644, flag: "wx" }).catch(keptWhereThere);
  g.__afkCellsJwtKey = key;
}

/** null for a file not there, and any other failure thrown on. */
function noneWhereMissing(e: NodeJS.ErrnoException): null {
  if (e.code === "ENOENT") return null;
  throw e;
}

/** Nothing for a file another writer made first (`wx`), and any other failure thrown on. */
function keptWhereThere(e: NodeJS.ErrnoException): void {
  if (e.code !== "EEXIST") throw e;
}

/** A new key at `priv`, or the one the other replica made first, read back. */
async function makeKey(priv: string): Promise<Buffer> {
  await mkdir(CELLS_ROOT, { recursive: true, mode: 0o700 });
  const pair = generateKeyPairSync("rsa", { modulusLength: 3072 });
  await writeFile(priv, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" }).catch(keptWhereThere);
  return readFile(/*turbopackIgnore: true*/ priv);
}

/** The key {@link loadCellsJwtKey} kept, or, in a process that never loaded it, read or made here. */
function signingKey(): KeyObject {
  if (g.__afkCellsJwtKey) return g.__afkCellsJwtKey;
  const { priv, pub } = keyFiles();
  if (!existsSync(/*turbopackIgnore: true*/ priv)) {
    mkdirSync(CELLS_ROOT, { recursive: true, mode: 0o700 });
    const pair = generateKeyPairSync("rsa", { modulusLength: 3072 });
    try {
      writeFileSync(priv, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  g.__afkCellsJwtKey = createPrivateKey(readFileSync(/*turbopackIgnore: true*/ priv));
  if (!existsSync(/*turbopackIgnore: true*/ pub)) writeFileSync(pub, createPublicKey(g.__afkCellsJwtKey).export({ type: "spki", format: "pem" }), { mode: 0o644 });
  return g.__afkCellsJwtKey;
}

/** The public half, PEM: what OpenBao's `jwt-cells` mount checks. Not a secret. */
export function cellsJwtPublicKey(): string {
  return createPublicKey(signingKey()).export({ type: "spki", format: "pem" }).toString();
}

/** The secret scope cells' clients read under: `board` on a hub, as the real board's are. */
export function cellsScope(): string {
  return process.env.AFK_CELLS_SCOPE?.trim() || "board";
}

/**
 * An environment's claims also name its `sub`, so each environment is an
 * entity of its own in OpenBao: a login overwrites its alias's metadata,
 * which the templated policy reads at every request (AFK-2405), so two
 * environments sharing a `sub` would each read the last one to sign in's.
 */
export function mintCellJwt(
  cellId: string,
  clientId: string,
  purpose: CellPurpose,
  now = Date.now(),
  environment?: CellEnvironmentClaims,
): { jwt: string; expiresAt: string } {
  const iat = Math.floor(now / 1000);
  const exp = iat + CELL_JWT_TTL_S;
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const claims = {
    iss: ISSUER,
    aud: "openbao",
    sub: `cell:${cellId}:client:${clientId}:${purpose}${environment ? `:product:${environment.product}:environment:${environment.environment}` : ""}`,
    iat,
    nbf: iat - 60,
    exp,
    cell: cellId,
    client: clientId,
    purpose,
    scope: cellsScope(),
    ...(environment ? { product: environment.product, environment: environment.environment } : {}),
  };
  const body = `${enc({ alg: "RS256", typ: "JWT" })}.${enc(claims)}`;
  const jwt = `${body}.${createSign("RSA-SHA256").update(body).sign(signingKey()).toString("base64url")}`;
  return { jwt, expiresAt: new Date(exp * 1000).toISOString() };
}
