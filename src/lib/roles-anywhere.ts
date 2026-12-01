import { createHash, createPrivateKey, sign, X509Certificate } from "node:crypto";
import type { AccountSecret } from "./account-token";
import { ROLES_ANYWHERE_REFUSED_BY } from "./domain/clients";

/**
 * IAM Roles Anywhere's `CreateSession` (AFK-2634): a certificate from the
 * installation's CA traded for an hour's credentials of a role, signed as
 * Roles Anywhere's guide has it, SigV4 with the certificate's key in place
 * of an access key (`AWS4-X509-ECDSA-SHA256` or `-RSA-SHA256`), the
 * certificate's serial number in place of the key's ID, and the
 * certificate itself in `X-Amz-X509`.
 *
 * A cell's agent makes its gateway's trade itself (`tradeRolesAnywhere` in
 * `cell-agent/gateway.mts`, AFK-3892), so this is only afk's server's: Check's
 * calls, on the certificate issued to the hub (`cell:hub account:<id>`). `runner/aws-session.mjs --roles-anywhere`
 * makes the same trade for Check's CLI turn.
 */

type Fetch = typeof fetch;

export interface RolesAnywhereTrust {
  trustAnchorArn: string;
  profileArn: string;
  roleArn: string;
  region: string;
}

/** Which part of the account's trust refused, as Check names it. */
export type RolesAnywhereRefuser = "anchor" | "profile" | "role" | null;

export class RolesAnywhereRefused extends Error {
  constructor(
    message: string,
    readonly refuser: RolesAnywhereRefuser,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A Roles Anywhere refusal, as Check's error and afk's own calls say it: which part refused, and IAM Roles Anywhere's own words. */
export function rolesAnywhereRefusal(e: RolesAnywhereRefused): string {
  const which = e.refuser ? ROLES_ANYWHERE_REFUSED_BY[e.refuser] : "IAM Roles Anywhere refused afk's certificate";
  return `${which}. (${e.message})`;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The decimal serial number Roles Anywhere names a certificate by. */
export function serialDecimal(cert: X509Certificate): string {
  return BigInt(`0x${cert.serialNumber}`).toString(10);
}

/** The signed request, apart from its body: what `createSession` sends. Exported for its test. */
export function signCreateSession(
  certificatePem: string,
  privateKeyPem: string,
  region: string,
  body: string,
  now: Date = new Date(),
): { url: string; headers: Record<string, string> } {
  const cert = new X509Certificate(certificatePem);
  const key = createPrivateKey(privateKeyPem);
  const algorithm = key.asymmetricKeyType === "ec" ? "AWS4-X509-ECDSA-SHA256" : "AWS4-X509-RSA-SHA256";
  const host = `rolesanywhere.${region}.amazonaws.com`;
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const day = amzDate.slice(0, 8);
  const signed: Record<string, string> = {
    "content-type": "application/json",
    host,
    "x-amz-date": amzDate,
    "x-amz-x509": cert.raw.toString("base64"),
  };
  const names = Object.keys(signed).sort();
  const canonical = ["POST", "/sessions", "", names.map((n) => `${n}:${signed[n]}\n`).join(""), names.join(";"), sha(body)].join("\n");
  const scope = `${day}/${region}/rolesanywhere/aws4_request`;
  const toSign = [algorithm, amzDate, scope, sha(canonical)].join("\n");
  const signature = sign("sha256", Buffer.from(toSign), key).toString("hex");
  return {
    url: `https://${host}/sessions`,
    headers: {
      "content-type": signed["content-type"],
      "x-amz-date": amzDate,
      "x-amz-x509": signed["x-amz-x509"],
      authorization: `${algorithm} Credential=${serialDecimal(cert)}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
  };
}

/**
 * Which of the trust anchor, the profile and the role a refusal names.
 * Roles Anywhere answers 403 `AccessDeniedException` with a message, and
 * says no more: "Untrusted signing certificate" or a disabled trust anchor
 * is the anchor's, a disabled or mismatched profile the profile's, and a
 * role that wouldn't be assumed (its trust policy refused the subject) the
 * role's.
 */
export function refuserOf(message: string): RolesAnywhereRefuser {
  const m = message.toLowerCase();
  if (/trust ?anchor|untrusted|certificate/.test(m)) return "anchor";
  if (/profile/.test(m)) return "profile";
  if (/role|assume/.test(m)) return "role";
  return null;
}

/** An hour's credentials of the account's role, in the shape `bedrockCall` signs with. */
export async function createSession(
  trust: RolesAnywhereTrust,
  certificatePem: string,
  privateKeyPem: string,
  doFetch: Fetch = fetch,
  durationSeconds = 3600,
): Promise<AccountSecret> {
  const body = JSON.stringify({
    durationSeconds,
    profileArn: trust.profileArn,
    roleArn: trust.roleArn,
    trustAnchorArn: trust.trustAnchorArn,
  });
  const { url, headers } = signCreateSession(certificatePem, privateKeyPem, trust.region, body);
  const res = await doFetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { message: text.slice(0, 200) };
  }
  if (!res.ok) {
    const m = parsed.message ?? parsed.Message;
    const message = typeof m === "string" ? m : `HTTP ${res.status}`;
    throw new RolesAnywhereRefused(message, refuserOf(message), res.status);
  }
  const set = (parsed.credentialSet as { credentials?: Record<string, string> }[] | undefined)?.[0]?.credentials;
  if (!set?.accessKeyId || !set.secretAccessKey || !set.sessionToken) {
    throw new RolesAnywhereRefused("Roles Anywhere answered with no credentials", null, res.status);
  }
  return { accessKeyId: set.accessKeyId, secretAccessKey: set.secretAccessKey, sessionToken: set.sessionToken, expiration: set.expiration ?? "" };
}
