import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomUUID, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afkOwnSecret, holdsAfkOwn, writeAfkOwn } from "./openbao";
import { afkHome } from "./repo-path";

/**
 * afk as an OIDC issuer (AFK-1073): the short-lived identity tokens a keyless
 * Claude account signs in with. Google Cloud's Workload Identity Federation
 * and AWS's `AssumeRoleWithWebIdentity` trust this issuer, so an Agent
 * Platform or Bedrock account holds no cloud key anywhere afk keeps one.
 *
 * - **One key per instance.** The real board's is one of afk's own secrets
 *   in OpenBao (`afk/issuer/signing`); anywhere else, a mode-600 file under
 *   the instance's own home. The tier's tokens never satisfy the board's
 *   trust, since each has its own key and its own issuer URL. OpenBao's own
 *   identity tokens were passed over: one issuer per namespace would have
 *   given the board and the tier one `iss`.
 * - **The issuer URL** is `AFK_ISSUER`: where the discovery document and the
 *   JWKS are published, which the hub's door does as static copies (AWS
 *   fetches them at every call; Google takes the JWKS uploaded). Unset, the
 *   instance mints nothing, and a keyless account's spawn fails saying so.
 * - **A token** names the account, never the session (`sub: account:<id>`),
 *   carries the audience its cloud's trust names, and lives ten minutes. A
 *   session's CLI asks for each one fresh (`runner/account-token.mjs`), so
 *   none outlives the call it was minted for.
 */

/** How long a token lives: long enough for one exchange, never a session. */
export const ACCOUNT_TOKEN_TTL_S = 600;

const OWN_PATH = "issuer/signing";
const OWN_REF = `openbao:afk/${OWN_PATH}`;

/** This instance's issuer URL, or null where it issues nothing. */
export function issuerUrl(env: Record<string, string | undefined> = process.env): string | null {
  const url = env.AFK_ISSUER?.trim().replace(/\/+$/, "");
  return url ? url : null;
}

/** Where a files board keeps the signing key, which the move into OpenBao reads once (AFK-10249). */
export function keyFile(): string {
  return path.join(/*turbopackIgnore: true*/ afkHome(), "issuer", "signing.pem");
}

function newPem(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ format: "pem", type: "pkcs8" }) as string;
}

/**
 * Make the instance's signing key where it has none: on OpenBao, written
 * through to afk's own secrets. Called at boot once afk's own are loaded, and
 * before a mint, so `signingKey` can stay synchronous for the classifiers.
 */
export async function ensureIssuerKey(): Promise<void> {
  if (!issuerUrl()) return;
  if (holdsAfkOwn()) {
    if (afkOwnSecret(OWN_REF)?.pem) return;
    await writeAfkOwn(OWN_PATH, { pem: newPem() });
    return;
  }
  await loadIssuerFileKey();
}

const g = globalThis as unknown as { __afkIssuerFileKey?: KeyObject };

/**
 * A files board's key, made where missing, read through `node:fs/promises`
 * and kept for {@link signingKey}: at boot and before a mint, since the home
 * may be a shared volume whose first calls wait seconds (AFK-15076). Nothing
 * where this instance issues nothing or OpenBao holds the key.
 */
export async function loadIssuerFileKey(): Promise<void> {
  if (g.__afkIssuerFileKey) return;
  if (!issuerUrl() || holdsAfkOwn()) return;
  const file = keyFile();
  let pem = await readFile(/*turbopackIgnore: true*/ file, "utf8").catch(noneWhereMissing);
  if (pem === null) {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const made = await writeFile(file, newPem(), { flag: "wx", mode: 0o600 }).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        // Another process made it first: read theirs.
        if (e.code !== "EEXIST") throw e;
        return false;
      },
    );
    if (made) await chmod(file, 0o600);
    pem = await readFile(/*turbopackIgnore: true*/ file, "utf8");
  }
  g.__afkIssuerFileKey ??= createPrivateKey(pem);
}

/** null for a file not there, and any other failure thrown on. */
function noneWhereMissing(e: NodeJS.ErrnoException): null {
  if (e.code === "ENOENT") return null;
  throw e;
}

/**
 * The private key tokens are signed with: OpenBao's, or the file key
 * {@link loadIssuerFileKey} kept, or, in a process that never loaded it,
 * read or made here. Throws where OpenBao holds none yet.
 */
function signingKey(): KeyObject {
  if (holdsAfkOwn()) {
    const pem = afkOwnSecret(OWN_REF)?.pem;
    if (!pem) throw new Error("afk's issuer has no signing key in OpenBao yet (afk/issuer/signing)");
    return createPrivateKey(pem);
  }
  if (g.__afkIssuerFileKey) return g.__afkIssuerFileKey;
  const file = keyFile();
  if (!existsSync(/*turbopackIgnore: true*/ file)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, newPem(), { flag: "wx", mode: 0o600 });
    chmodSync(file, 0o600);
  }
  g.__afkIssuerFileKey = createPrivateKey(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  return g.__afkIssuerFileKey;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The public half as a JWK, with its RFC 7638 thumbprint as `kid`. */
function publicJwk(): { kty: string; n: string; e: string; kid: string; alg: "RS256"; use: "sig" } {
  const jwk = createPublicKey(signingKey()).export({ format: "jwk" }) as { kty: string; n: string; e: string };
  const kid = b64url(createHash("sha256").update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n })).digest());
  return { kty: jwk.kty, n: jwk.n, e: jwk.e, kid, alg: "RS256", use: "sig" };
}

/** The JWKS a cloud's trust verifies tokens with. */
export function issuerJwks(): { keys: ReturnType<typeof publicJwk>[] } {
  return { keys: [publicJwk()] };
}

/** The OIDC discovery document, as `<issuer>/.well-known/openid-configuration` serves it. */
export function issuerDiscovery(): Record<string, unknown> {
  const iss = issuerUrl();
  if (!iss) throw new Error("this afk has no issuer (AFK_ISSUER)");
  return {
    issuer: iss,
    jwks_uri: `${iss}/jwks`,
    response_types_supported: ["id_token"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    claims_supported: ["sub", "aud", "iss", "exp", "iat", "nbf", "jti"],
  };
}

/** The subject a keyless account's tokens carry: the account, never a session. */
export function accountSubject(accountId: string): string {
  return `account:${accountId}`;
}

/**
 * A token for this account, for this audience, ten minutes long. Throws
 * where this instance issues nothing, or has no key yet.
 */
export function mintAccountToken(accountId: string, audience: string, now = Date.now()): { token: string; expiresAt: number } {
  const iss = issuerUrl();
  if (!iss) throw new Error("this afk issues no tokens (AFK_ISSUER is unset), so a keyless account can't sign in");
  const key = signingKey();
  const iat = Math.floor(now / 1000);
  const exp = iat + ACCOUNT_TOKEN_TTL_S;
  const header = { alg: "RS256", typ: "JWT", kid: publicJwk().kid };
  const claims = { iss, sub: accountSubject(accountId), aud: audience, iat, nbf: iat - 30, exp, jti: randomUUID() };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return { token: `${input}.${b64url(sign("sha256", Buffer.from(input), key))}`, expiresAt: exp };
}
