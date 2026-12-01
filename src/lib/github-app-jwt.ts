import { createSign } from "node:crypto";

/** GitHub's REST API, which the reader App's adapters call too (AFK-2650). */
export const API = "https://api.github.com";

function b64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * The App's own JWT, RS256, good for nine minutes and backdated one against
 * clock drift — what GitHub asks for to mint an installation token. Apart
 * from `git-of-record.ts`, so the reader App's adapters sign without loading
 * the git of record (AFK-8853).
 */
export function appJwt(app: { appId: number; pem: string }, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(app.appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(app.pem))}`;
}
