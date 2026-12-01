import { createHash, randomUUID, verify, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afkHome } from "../repo-path";
import { standInsAllowed } from "./types";

/**
 * Microsoft's sign-in, in memory, for the integration tier's fixture and the
 * suite (AFK-1001): what `mint-graph-token` reaches where its authority is
 * `stub://login`. It answers the client-credentials grant the way Microsoft
 * documents it, and checks what Microsoft checks of a certificate's client
 * assertion: the app is registered with that certificate, the thumbprint
 * names it, the signature is its key's, and the audience, issuer, subject
 * and expiry are right. Apps are registered in memory by the suite, or in
 * `<AFK_HOME>/stub-graph/apps.json` (client id → certificate PEM) by the
 * tier's seed.
 */

const apps = ((globalThis as unknown as { __afkGraphStubApps?: Map<string, string> }).__afkGraphStubApps ??= new Map());

export function registerStubGraphApp(clientId: string, certificate: string): void {
  apps.set(clientId.toLowerCase(), certificate);
}

function certificateOf(clientId: string): string | null {
  const held = apps.get(clientId.toLowerCase());
  if (held) return held;
  try {
    const file = JSON.parse(readFileSync(path.join(/*turbopackIgnore: true*/ afkHome(), "stub-graph", "apps.json"), "utf8")) as Record<string, string>;
    return Object.entries(file).find(([k]) => k.toLowerCase() === clientId.toLowerCase())?.[1] ?? null;
  } catch {
    return null;
  }
}

const refuse = (status: number, error: string, description: string) =>
  new Response(JSON.stringify({ error, error_description: description }), { status, headers: { "content-type": "application/json" } });

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export const graphStubFetch: typeof fetch = async (input, init) => {
  if (!standInsAllowed()) throw new Error("stub://login is the integration tier's stand-in for Microsoft's sign-in, and this afk is not the tier");
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const m = /^stub:\/\/login\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url);
  if (!m || (init?.method ?? "GET").toUpperCase() !== "POST") return refuse(404, "not_found", `no stub for ${url}`);
  const form = new URLSearchParams(String(init?.body ?? ""));
  if (form.get("grant_type") !== "client_credentials") return refuse(400, "unsupported_grant_type", "only client_credentials");
  if (form.get("client_assertion_type") !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer") return refuse(400, "invalid_request", "AADSTS50027: a client assertion is required");
  const clientId = form.get("client_id") ?? "";
  const pem = certificateOf(clientId);
  if (!pem) return refuse(400, "unauthorized_client", `AADSTS700016: application ${clientId} was not found in the directory`);
  const [h, p, s] = (form.get("client_assertion") ?? "").split(".");
  if (!h || !p || !s) return refuse(401, "invalid_client", "AADSTS50027: the assertion is not a JWT");
  const header = JSON.parse(Buffer.from(h, "base64url").toString()) as Record<string, string>;
  const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
  const cert = new X509Certificate(pem);
  if (header["x5t#S256"] !== b64url(createHash("sha256").update(cert.raw).digest())) return refuse(401, "invalid_client", "AADSTS700027: the certificate's thumbprint is not registered for the app");
  if (!verify("sha256", Buffer.from(`${h}.${p}`), cert.publicKey, Buffer.from(s, "base64url"))) return refuse(401, "invalid_client", "AADSTS700027: the assertion's signature is not the certificate's");
  if (claims.aud !== url || claims.iss !== clientId || claims.sub !== clientId) return refuse(401, "invalid_client", "AADSTS700024: the assertion's audience, issuer or subject is wrong");
  if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now()) return refuse(401, "invalid_client", "AADSTS700024: the assertion has expired");
  const scope = form.get("scope") ?? "";
  const iat = Math.floor(Date.now() / 1000);
  const token = [
    b64url(JSON.stringify({ alg: "none", typ: "JWT" })),
    b64url(JSON.stringify({ aud: scope.replace(/\/\.default$/, ""), tid: m[1], appid: clientId, iat, exp: iat + 3599, stub: true, jti: randomUUID() })),
    b64url("stub"),
  ].join(".");
  return new Response(JSON.stringify({ token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: token }), { status: 200, headers: { "content-type": "application/json" } });
};
