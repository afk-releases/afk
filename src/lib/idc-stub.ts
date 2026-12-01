import { randomBytes } from "node:crypto";

/**
 * IAM Identity Center's OIDC service as a tier and the suite see it
 * (AFK-8027), since no tier reaches Identity Center: what `kiro-signin.ts`
 * calls in place of `oidc.<region>.amazonaws.com` where `kiroStubbed()`, as
 * `kiro-stub.ts` stands in for Kiro's management API.
 *
 * It answers the three calls a device-flow sign-in makes, in the shapes
 * AFK-7462's record saw: register a client, start a device authorization,
 * and trade a device code or a refresh token for an access token. Nobody
 * approves anything on it: a device code is approved by itself at its
 * second poll, so a copy shows *Waiting* and then *Profiles*. The start
 * URL's first label picks how it ends, for the tests and a copy:
 * - `denied`: the person turns the request down (`access_denied`);
 * - `expired`: the code runs out before it is approved (`expired_token`);
 * - `untrusted`: the verification link is on a host afk mustn't show;
 * - `noprofile`: the sign-in reaches no Kiro profile;
 * - `deviceoff`: Kiro refuses a device-flow sign-in for the profile;
 * - `ended`: a refresh answers that the Identity Center session has ended.
 * A refresh token it never issued answers `invalid_grant` "Invalid refresh
 * token provided", and one named `aorStandinbusyX…` a bare 503, a defect
 * (AFK-11143).
 * Anything else signs in to the stand-in seat, and the label `regional` does
 * so with a link on AWS's sign-in host for the Region,
 * `https://<region>.signin.aws/platform/authorize?request_uri=…` (AFK-9510).
 */

/** The access tokens the stand-in issues, which `kiro-stub.ts` takes as a sign-in to its seat. */
export const IDC_STANDIN_PREFIX = "aoaStandin";

/** The profile the stand-in seat answers, in eu-central-1. */
export const IDC_STANDIN_PROFILE_ARN = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDINSIGNIN";

/** The ways a stand-in sign-in can end, by the start URL's first label. */
export const IDC_STANDIN_ENDINGS = ["denied", "expired", "untrusted", "noprofile", "deviceoff", "ended"] as const;
export type IdcStandinEnding = (typeof IDC_STANDIN_ENDINGS)[number];

/** Which ending a stand-in access token was issued for, or null for the stand-in seat itself. */
export function idcStandinEnding(accessToken: string): IdcStandinEnding | null {
  const m = new RegExp(`^${IDC_STANDIN_PREFIX}([a-z]*)X`).exec(accessToken);
  return m && (IDC_STANDIN_ENDINGS as readonly string[]).includes(m[1]) ? (m[1] as IdcStandinEnding) : null;
}

interface Device {
  ending: IdcStandinEnding | null;
  polls: number;
}

const DEVICES = Symbol.for("afk.idc-stub.devices");
type DeviceGlobal = typeof globalThis & { [DEVICES]?: Map<string, Device> };
const devices = (): Map<string, Device> => ((globalThis as DeviceGlobal)[DEVICES] ??= new Map());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const opaque = (n = 24) => randomBytes(n).toString("base64url");

function endingOf(startUrl: unknown): IdcStandinEnding | null {
  try {
    const label = new URL(String(startUrl)).hostname.split(".")[0];
    return (IDC_STANDIN_ENDINGS as readonly string[]).includes(label) ? (label as IdcStandinEnding) : null;
  } catch {
    return null;
  }
}

/** A refresh token the stand-in issues, which names the ending its sign-in was made for. */
const refreshFor = (ending: IdcStandinEnding | null) => `aorStandin${ending ?? ""}X${opaque()}`;
const accessFor = (ending: IdcStandinEnding | null) => `${IDC_STANDIN_PREFIX}${ending ?? ""}X${opaque(48)}`;

/** A refresh token traded for an access token, by the ending its sign-in was made for. */
function refreshAnswer(refreshToken: unknown): Response {
  const ending = /^aorStandin([a-z]*)X/.exec(String(refreshToken ?? ""))?.[1];
  if (ending === undefined) return json(400, { error: "invalid_grant", error_description: "Invalid refresh token provided" });
  if (ending === "busy") return new Response("", { status: 503 });
  if (ending === "ended") return json(400, { error: "invalid_grant", error_description: "Resource not found" });
  return json(200, { accessToken: accessFor((ending || null) as IdcStandinEnding | null), tokenType: "Bearer", expiresIn: 3600 });
}

export const idcStubFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const region = /^oidc\.([a-z0-9-]+)\.amazonaws\.com$/.exec(url.hostname)?.[1];
  if (!region) return json(404, { error: "not_found" });
  const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
  switch (url.pathname) {
    case "/client/register":
      return json(200, {
        clientId: `standin-client-${opaque(8)}`,
        clientSecret: `eyJraWQiOiJzdGFuZGluIn0.eyJzdGFuZGluIjoiY2xpZW50In0.${opaque(32)}`,
        clientIdIssuedAt: Math.floor(Date.now() / 1000),
        clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 90 * 86_400,
      });
    case "/device_authorization": {
      const ending = endingOf(body.startUrl);
      const deviceCode = opaque();
      devices().set(deviceCode, { ending, polls: 0 });
      const userCode = `${opaque(3).replace(/[^A-Za-z]/g, "Q").slice(0, 4).toUpperCase()}-${opaque(3).replace(/[^A-Za-z]/g, "Z").slice(0, 4).toUpperCase()}`;
      const host = ending === "untrusted" ? "sign-in.example.com" : new URL(String(body.startUrl)).hostname;
      const regional = host.split(".")[0] === "regional" ? `https://${region}.signin.aws/platform/authorize?request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3A${opaque(16)}` : null;
      return json(200, {
        deviceCode,
        userCode,
        verificationUri: regional ?? `https://${host}/start/#/device`,
        verificationUriComplete: regional ?? `https://${host}/start/#/device?user_code=${userCode}`,
        expiresIn: 600,
        interval: 1,
      });
    }
    case "/token": {
      if (body.grantType === "refresh_token") return refreshAnswer(body.refreshToken);
      const device = devices().get(String(body.deviceCode ?? ""));
      if (!device) return json(400, { error: "invalid_grant" });
      device.polls++;
      if (device.ending === "denied") return json(400, { error: "access_denied" });
      if (device.ending === "expired") return json(400, { error: "expired_token" });
      if (device.polls < 2) return json(400, { error: "authorization_pending" });
      devices().delete(String(body.deviceCode));
      return json(200, { accessToken: accessFor(device.ending), refreshToken: refreshFor(device.ending), tokenType: "Bearer", expiresIn: 3600 });
    }
    default:
      return json(404, { error: "not_found" });
  }
};
