import { createHash, createPrivateKey, randomUUID, sign, X509Certificate } from "node:crypto";
import { z } from "zod";
import { readDeliverySecret } from "../delivery/secrets";
import { readAscKey } from "../delivery/asc-key";
import { graphStubFetch } from "./graph-stub";
import { standInsAllowed, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * Short-lived tokens minted from signing credentials (AFK-1001). The
 * signing key is a delivery secret afk's server reads; the session gets the
 * token, never the key, and the record keeps the token's expiry, scope and
 * a sha256 prefix, never the token (both are JWTs, which redaction's `jwt`
 * pattern masks in transcripts, AFK-994).
 *
 * - **mint-asc-token**: an App Store Connect JWT carrying Apple's `scope`
 *   claim, so it reaches only the requests it lists, each of them on the
 *   one app the declaration names; twenty minutes at most.
 * - **mint-graph-token**: a Microsoft Graph token by the client-credentials
 *   grant, the app proving itself with a certificate (a client assertion
 *   signed by its key), so no client secret exists. It reaches what the app
 *   registration was consented to, and no more.
 */

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const fingerprint = (token: string) => `sha256:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;

let fetchImpl: typeof fetch = (...a) => fetch(...a);
/** The suite's Microsoft login. */
export function setTokenFetchForTests(f: typeof fetch | null): void {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

interface AscConfig {
  app: string;
  scope: string[];
  minutes: number;
}

/** An App Store Connect JWT for `scope`, signed with the team key, valid `minutes`. */
export function scopedAscToken(key: { keyId: string; issuerId: string; p8: string }, scope: string[], minutes: number, now = Date.now()): { token: string; expires: number } {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: key.keyId, typ: "JWT" }));
  const iat = Math.floor(now / 1000);
  const exp = iat + minutes * 60;
  const payload = b64url(JSON.stringify({ iss: key.issuerId, iat, exp, aud: "appstoreconnect-v1", scope }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key: createPrivateKey(key.p8), dsaEncoding: "ieee-p1363" });
  return { token: `${header}.${payload}.${b64url(signature)}`, expires: exp * 1000 };
}

/**
 * The collections whose GET takes `filter[app]` (AFK-2194), each with Apple's
 * reference page. A collection missing here might ignore the filter and list
 * every app's rows, so only those Apple documents it on pass.
 */
const APP_FILTERED: Record<string, string> = {
  builds: "https://developer.apple.com/documentation/appstoreconnectapi/get-v1-builds",
};

/**
 * Whether a scope entry reaches `app` and no other app on the team (AFK-2194).
 * Apple matches an entry by method, path and query, never a body, so it
 * passes in two forms only: a path whose first resource is `apps/<app>`, or a
 * GET on a collection that takes `filter[app]`, filtered to `<app>` alone. An
 * allowlist of characters refuses what a parser could read another way:
 * `%`, `#`, `;`, `+`, `\`, a second `?`, and `.` or `..` segments.
 */
export function onOneApp(entry: string, app: string): boolean {
  const m = /^(GET|POST|PATCH|DELETE) \/v\d+((?:\/[A-Za-z0-9]+)+)(?:\?([A-Za-z0-9[\].]+=[A-Za-z0-9.,_-]+(?:&[A-Za-z0-9[\].]+=[A-Za-z0-9.,_-]+)*))?$/.exec(entry);
  if (!m) return false;
  const [, method, path, query] = m;
  const segments = path.slice(1).split("/");
  const params = (query ? query.split("&") : []).map((p) => p.split("=") as [string, string]);
  // A key Apple might read as the app filter in another spelling (`filter[app][]`, `filter[APP]`) is refused, not compared.
  if (params.some(([k]) => k !== "filter[app]" && k.toLowerCase().startsWith("filter[app"))) return false;
  const apps = params.filter(([k]) => k === "filter[app]").map(([, v]) => v);
  if (apps.some((v) => v !== app)) return false;
  if (segments[0] === "apps") return segments[1] === app;
  return method === "GET" && segments.length === 1 && Object.hasOwn(APP_FILTERED, segments[0]) && apps.length === 1;
}

export const mintAscToken: AfkTool<AscConfig> = {
  name: "mint-asc-token",
  summary: "Mints an App Store Connect token (at most 20 minutes) carrying Apple's scope claim: it reaches only the requests the declaration lists, each on its one app. The team key stays on afk's server.",
  config: z.object({
    app: z.string().regex(/^\d{6,15}$/, "the app's App Store Connect id, digits").describe("The app every scope entry names"),
    scope: z
      .array(z.string().regex(/^(GET|POST|PATCH|DELETE) \/v\d+\/\S+$/, "METHOD /v1/…, as Apple's scope claim takes it"))
      .min(1)
      .max(20)
      .describe("The requests the token may make: GET /v1/apps/<app>/builds…"),
    minutes: z.number().int().min(1).max(20).default(20),
  }),
  needs: "anywhere",
  credential: "required",
  args: () => ({}),
  check: (c) => {
    const off = c.scope.filter((s) => !onOneApp(s, c.app));
    return off.length ? `every scope entry reaches the app ${c.app} alone (/v1/apps/${c.app}/…, or GET /v1/builds?filter[app]=${c.app}): ${off.join(", ")} doesn't` : null;
  },
  describe: (c) => [`an App Store Connect token for app ${c.app}, ${c.minutes} minutes, scope: ${c.scope.join("; ")}`],
  async run(r: AfkRun<AscConfig>): Promise<AfkResult> {
    const key = readAscKey(await readDeliverySecret(r.place.credential!), r.place.credential!);
    const { token, expires } = scopedAscToken(key, r.config.scope, r.config.minutes);
    const at = new Date(expires).toISOString();
    return {
      code: 0,
      out: `minted an App Store Connect token for app ${r.config.app}, key ${key.keyId}, expiring ${at}, scope ${r.config.scope.join("; ")}: ${fingerprint(token)} (the token went to the caller, not this record)`,
      reply: { token, expires_at: at, scope: r.config.scope, use: "Authorization: Bearer <token>, against https://api.appstoreconnect.apple.com" },
    };
  },
};

interface GraphConfig {
  tenant: string;
  clientId: string;
  authority: string;
  scope: string;
}

/** A client assertion: a JWT signed by the certificate's key, naming the certificate by its thumbprints. */
export function clientAssertion(cert: { certificate: string; key: string }, clientId: string, audience: string, now = Date.now()): string {
  const der = new X509Certificate(cert.certificate).raw;
  const header = b64url(
    JSON.stringify({ alg: "RS256", typ: "JWT", x5t: b64url(createHash("sha1").update(der).digest()), "x5t#S256": b64url(createHash("sha256").update(der).digest()) }),
  );
  const iat = Math.floor(now / 1000);
  const payload = b64url(JSON.stringify({ aud: audience, iss: clientId, sub: clientId, jti: randomUUID(), nbf: iat, iat, exp: iat + 600 }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), createPrivateKey(cert.key));
  return `${header}.${payload}.${b64url(signature)}`;
}

export const mintGraphToken: AfkTool<GraphConfig> = {
  name: "mint-graph-token",
  summary: "Mints a Microsoft Graph token (about an hour) for an app registration that proves itself with a certificate: it reaches what that app was consented to. The certificate's key stays on afk's server.",
  config: z.object({
    tenant: z.string().regex(/^[0-9a-f-]{36}$|^[a-z0-9.-]+\.[a-z]{2,}$/i, "the tenant's id or domain"),
    clientId: z.string().regex(/^[0-9a-f-]{36}$/i, "the app registration's client id"),
    authority: z.string().default("https://login.microsoftonline.com").describe("Microsoft's sign-in; stub://login only on the integration tier and in the suite"),
    scope: z.string().regex(/^\S+\/\.default$/).default("https://graph.microsoft.com/.default"),
  }),
  needs: "anywhere",
  credential: "required",
  args: () => ({}),
  check: (c) => {
    if (c.authority.startsWith("stub://")) return standInsAllowed() ? null : `${c.authority} is the integration tier's stand-in, and this afk is not the tier`;
    return /^https:\/\/login\.(microsoftonline\.com|microsoftonline\.us|partner\.microsoftonline\.cn)$/.test(c.authority) ? null : `${c.authority} is not Microsoft's sign-in`;
  },
  describe: (c) => [`a token for app ${c.clientId} in tenant ${c.tenant}, scope ${c.scope}, by its certificate, from ${c.authority}`],
  async run(r: AfkRun<GraphConfig>): Promise<AfkResult> {
    const held = await readDeliverySecret(r.place.credential!);
    if (!held.certificate || !held.key) return { code: 1, out: `${r.place.credential} holds no certificate and key (fields certificate and key, PEM)` };
    const url = `${r.config.authority.replace(/\/+$/, "")}/${r.config.tenant}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      client_id: r.config.clientId,
      scope: r.config.scope,
      grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: clientAssertion({ certificate: held.certificate, key: held.key }, r.config.clientId, url),
    });
    const doFetch = r.config.authority.startsWith("stub://") ? graphStubFetch : fetchImpl;
    const res = await doFetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(), signal: AbortSignal.timeout(30_000) });
    const got = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !got.access_token) return { code: 1, out: `Microsoft's sign-in refused it (${res.status}): ${got.error ?? ""} ${(got.error_description ?? "").split("\n")[0]}`.trim() };
    const at = new Date(Date.now() + (got.expires_in ?? 3600) * 1000).toISOString();
    return {
      code: 0,
      out: `minted a token for app ${r.config.clientId} in ${r.config.tenant}, scope ${r.config.scope}, expiring ${at}: ${fingerprint(got.access_token)} (the token went to the caller, not this record)`,
      reply: { token: got.access_token, expires_at: at, scope: r.config.scope, use: "Authorization: Bearer <token>, against https://graph.microsoft.com" },
    };
  },
};
