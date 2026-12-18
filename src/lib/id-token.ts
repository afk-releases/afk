import { constants, createPublicKey, verify as verifySignature, type JsonWebKey, type KeyObject } from "node:crypto";
import { log } from "./log";
import { enterStage, outsideRequest } from "./request-note";

/**
 * Who a hub's sign-in is, read from the ID token itself (AFK-1036, P1 of
 * the multi-user plan). The front door signs people in with the AFK's
 * identity provider and forwards the provider's ID token in
 * {@link ID_TOKEN_HEADER}; afk's server verifies it again here, against the
 * issuer's own keys, rather than trusting a name the door put in a header.
 * A person is the token's issuer and subject (ADR 0075): a name or an email
 * can be renamed or reissued, a subject cannot.
 *
 * The door is neutral about providers, and so is this: which claim is the
 * subject, the name, the email and the groups is configuration, from the
 * hub's chart ({@link idTokenConfig}). Entra's subject is `oid` (its `sub` is
 * pairwise, a different value for every app) and its groups are app roles,
 * `roles`. Cognito's are `sub` and `cognito:groups`. A groups claim arrives
 * as a JSON array, as a JSON array encoded in a string (IAM Identity Center
 * through a Cognito bridge, AFK-1032), or as a delimited string, so
 * {@link groupsOf} reads all three.
 *
 * Nothing here is fetched but the issuer's keys (its JWKS), kept for ten
 * minutes, then fetched again behind the look that finds them lapsed
 * (AFK-7934), and early only for a key id they don't hold.
 */

/** The header a hub's front door forwards the provider's ID token in (`deploy/hub/chart/templates/door.yaml`). */
export const ID_TOKEN_HEADER = "x-afk-id-token";

export type GroupsFormat = "auto" | "array" | "json" | "delimited";

export interface IdTokenConfig {
  /** The issuer the token must name, exactly: `iss`. */
  issuer: string;
  /** The client id the token must be for: one of `aud`. */
  audience: string;
  /** Where the issuer publishes its signing keys. */
  jwksUri: string;
  /** The claim that names the person for good: `sub`, or Entra's `oid`. */
  subjectClaim: string;
  /** The claims to read a display name from, first present wins. */
  nameClaims: string[];
  /** The claims to read an email or sign-in name from, first present wins. */
  emailClaims: string[];
  /** The claim holding the person's groups or app roles; empty for none. */
  groupsClaim: string;
  groupsFormat: GroupsFormat;
  /** What separates groups in a delimited groups claim. */
  groupsDelimiter: string;
}

/** Who signed in, as their verified ID token says. */
export interface SignedIn {
  issuer: string;
  subject: string;
  /** A display name; the email or the subject where the token gives none. */
  name: string;
  email: string | null;
  groups: string[];
  /** When the person signed in, from the token's `iat`: what their groups are "as of" (AFK-1037). */
  signedInAt?: string | null;
  /**
   * The token's own `email` claim, only where its `email_verified` claim is
   * exactly `true` (AFK-14304): what alone binds a Guest named before their
   * first sign-in (the Security standard's *Who is let in*). Never the
   * configured email claims, which may read a sign-in name; null where
   * either claim is missing or not so.
   */
  verifiedEmail?: string | null;
}

export type TokenVerdict = { ok: true; signedIn: SignedIn } | { ok: false; reason: string };

const list = (v: string | undefined, fallback: string[]) => {
  const parts = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : fallback;
};

/**
 * The hub's sign-in settings, from the environment the chart gives its
 * server (`AFK_OIDC_*`); null where no provider is configured, and then
 * nobody signs in on the people route.
 */
export function idTokenConfig(env: Record<string, string | undefined> = process.env): IdTokenConfig | null {
  const issuer = env.AFK_OIDC_ISSUER?.trim();
  const audience = env.AFK_OIDC_CLIENT_ID?.trim();
  const jwksUri = env.AFK_OIDC_JWKS_URI?.trim();
  if (!issuer || !audience || !jwksUri) return null;
  const format = (env.AFK_OIDC_GROUPS_FORMAT?.trim() || "auto") as GroupsFormat;
  return {
    issuer,
    audience,
    jwksUri,
    subjectClaim: env.AFK_OIDC_SUBJECT_CLAIM?.trim() || "sub",
    nameClaims: list(env.AFK_OIDC_NAME_CLAIM, ["name"]),
    emailClaims: list(env.AFK_OIDC_EMAIL_CLAIM, ["preferred_username", "email"]),
    groupsClaim: env.AFK_OIDC_GROUPS_CLAIM?.trim() ?? "groups",
    groupsFormat: ["auto", "array", "json", "delimited"].includes(format) ? format : "auto",
    groupsDelimiter: env.AFK_OIDC_GROUPS_DELIMITER || ",",
  };
}

/**
 * A groups claim as a list, whichever shape it came in: an array, a string
 * holding a JSON array, or a delimited string. `auto` takes an array as one,
 * a string opening with `[` as JSON, and any other string as delimited.
 * Anything else, or a claim that doesn't parse as its format says, is no
 * groups at all: a sign-in is never refused for its groups.
 */
export function groupsOf(value: unknown, format: GroupsFormat = "auto", delimiter = ","): string[] {
  const clean = (xs: unknown[]) => [...new Set(xs.filter((x): x is string | number => typeof x === "string" || typeof x === "number").map((x) => String(x).trim()).filter(Boolean))];
  if (Array.isArray(value)) return format === "auto" || format === "array" ? clean(value) : [];
  if (typeof value !== "string") return [];
  const text = value.trim();
  if (format === "json" || (format === "auto" && text.startsWith("["))) {
    try {
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) ? clean(parsed) : [];
    } catch {
      return [];
    }
  }
  if (format === "auto" || format === "delimited") return clean(text.split(delimiter));
  return [];
}

function firstString(claims: Record<string, unknown>, names: string[]): string | null {
  for (const n of names) {
    const v = claims[n];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

/** Who a verified token's claims say signed in, by the configured claims. */
export function signedInFrom(claims: Record<string, unknown>, config: IdTokenConfig): SignedIn | { reason: string } {
  const subject = claims[config.subjectClaim];
  if (typeof subject !== "string" || !subject.trim()) return { reason: `the ID token has no ${config.subjectClaim} claim` };
  const email = firstString(claims, config.emailClaims);
  return {
    issuer: config.issuer,
    subject: subject.trim(),
    name: firstString(claims, config.nameClaims) ?? email ?? subject.trim(),
    email,
    groups: config.groupsClaim ? groupsOf(claims[config.groupsClaim], config.groupsFormat, config.groupsDelimiter) : [],
    signedInAt: typeof claims.iat === "number" && Number.isFinite(claims.iat) ? new Date(claims.iat * 1000).toISOString() : null,
    verifiedEmail: verifiedEmailOf(claims),
  };
}

/** The `email` claim where `email_verified` is exactly `true`, trimmed; null otherwise (AFK-14304). */
export function verifiedEmailOf(claims: Record<string, unknown>): string | null {
  if (claims.email_verified !== true || typeof claims.email !== "string") return null;
  return claims.email.trim() || null;
}

/* ---------------------------------------------------------------------------
 * The signature.
 * ------------------------------------------------------------------------- */

type Jwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

const ALGORITHMS: Record<string, { hash: string; kty: string; pss?: boolean; ec?: boolean }> = {
  RS256: { hash: "sha256", kty: "RSA" },
  RS384: { hash: "sha384", kty: "RSA" },
  RS512: { hash: "sha512", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: true },
  PS384: { hash: "sha384", kty: "RSA", pss: true },
  PS512: { hash: "sha512", kty: "RSA", pss: true },
  ES256: { hash: "sha256", kty: "EC", ec: true },
  ES384: { hash: "sha384", kty: "EC", ec: true },
  ES512: { hash: "sha512", kty: "EC", ec: true },
};

/** How far a token's clock may disagree with afk's. */
const SKEW_S = 60;
/** How long the issuer's keys answer before a look fetches them again behind itself. */
const KEYS_TTL_MS = 10 * 60_000;
/** The soonest the keys are fetched again for a key id they don't hold. */
const REFETCH_MS = 30_000;
/** How long a fetch of the keys may take: past it, a refresh behind the looks no longer vouches for the kept keys. */
const FETCH_TIMEOUT_MS = 5_000;

export type FetchKeys = (uri: string) => Promise<{ keys?: Jwk[] }>;

/** An issuer's keys as last fetched: when, and whether a refresh behind the looks has failed since. */
interface HeldKeys {
  keys: Jwk[];
  at: number;
  failed?: boolean;
}

/** One fetch of an issuer's keys in flight, which every look that needs them joins. */
interface Flight {
  started: number;
  done: Promise<Jwk[]>;
}

/** On `globalThis` (Verification standard 2.15): the proxy's bundle and every route's load this module, and one keep serves them all. */
const g = globalThis as unknown as { __afkJwks?: Map<string, HeldKeys>; __afkJwksFlights?: Map<string, Flight> };
const held = (g.__afkJwks ??= new Map());
const flights = (g.__afkJwksFlights ??= new Map());

async function defaultFetch(uri: string): Promise<{ keys?: Jwk[] }> {
  const res = await fetch(uri, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${uri} answered ${res.status}`);
  return (await res.json()) as { keys?: Jwk[] };
}

/** The fetch of `uri`'s keys in flight, joined, or a new one where none is or the last outlived its timeout: one at a time. */
function fetchOnce(uri: string, fetchKeys: FetchKeys, now: number): Flight {
  const going = flights.get(uri);
  if (going && now - going.started < FETCH_TIMEOUT_MS) return going;
  const flight: Flight = {
    started: now,
    done: fetchKeys(uri)
      .then(({ keys = [] }) => {
        held.set(uri, { keys, at: now });
        return keys;
      })
      .finally(() => {
        if (flights.get(uri) === flight) flights.delete(uri);
      }),
  };
  flights.set(uri, flight);
  return flight;
}

/**
 * Fetch `uri`'s keys again behind the look (AFK-7934): outside its request
 * note, so the fetch is no look's cost, and ending in a `.catch`, which
 * marks the kept keys as no longer vouched for, so the next look fetches
 * itself, as it did before.
 */
function refreshBehind(uri: string, fetchKeys: FetchKeys, now: number, kept: HeldKeys): Flight {
  const flight = outsideRequest(() => fetchOnce(uri, fetchKeys, now));
  flight.done.catch((err) => {
    if (held.get(uri) === kept) kept.failed = true;
    log.warn("id-token", `the issuer's keys could not be fetched again behind a look: ${(err as Error).message}`);
  });
  return flight;
}

/**
 * The issuer's keys that may have signed a token naming `kid`. Kept ten
 * minutes from each fetch; then a look answers with the kept keys while one
 * fetch behind it reads them again (AFK-7934), for as long as that fetch is
 * running inside its timeout. Once it has failed or outlived its timeout,
 * the next look fetches the keys itself and waits, as every lapsed look did
 * before, so no key is trusted for longer than ten minutes and one fetch
 * past its last reading (the Security lead's answer). A key id the kept keys
 * lack is fetched for at once, at most every 30 s.
 */
async function keyFor(uri: string, kid: string | undefined, fetchKeys: FetchKeys, now: number): Promise<Jwk[]> {
  const find = (keys: Jwk[]) => keys.filter((k) => kid === undefined || k.kid === kid);
  const cached = held.get(uri);
  if (cached) {
    const age = now - cached.at;
    const found = find(cached.keys);
    if (age < KEYS_TTL_MS && (found.length || age < REFETCH_MS)) return found;
    if (age >= KEYS_TTL_MS && found.length && !cached.failed) {
      const refresh = flights.get(uri) ?? refreshBehind(uri, fetchKeys, now, cached);
      if (now - refresh.started < FETCH_TIMEOUT_MS) return found;
    }
  }
  // Waited on, so split apart from the rest of the proxy's time.
  const leave = enterStage("keys");
  try {
    return find(await fetchOnce(uri, fetchKeys, now).done);
  } finally {
    leave();
  }
}

/** Forget every issuer's keys: for a test. */
export function forgetKeys(): void {
  held.clear();
  flights.clear();
}

function b64url(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

/**
 * Verify a compact JWS ID token against the configured issuer: its
 * signature by a key the issuer publishes, its issuer, its audience and its
 * lifetime. The `none` algorithm, and any algorithm whose family doesn't
 * match the key's, are refused.
 */
export async function verifyIdToken(
  token: string,
  config: IdTokenConfig,
  opts: { fetchKeys?: FetchKeys; now?: number } = {},
): Promise<TokenVerdict> {
  const now = opts.now ?? Date.now();
  const parts = token.trim().split(".");
  if (parts.length !== 3) return { ok: false, reason: "the ID token is not a signed JWT" };
  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(b64url(parts[0]).toString("utf8"));
    claims = JSON.parse(b64url(parts[1]).toString("utf8"));
  } catch {
    return { ok: false, reason: "the ID token does not parse" };
  }
  const alg = header.alg ? ALGORITHMS[header.alg] : undefined;
  if (!alg) return { ok: false, reason: `the ID token's algorithm ${header.alg ?? "(none)"} is not one afk accepts` };
  let candidates: Jwk[];
  try {
    candidates = await keyFor(config.jwksUri, header.kid, opts.fetchKeys ?? defaultFetch, now);
  } catch (err) {
    return { ok: false, reason: `the issuer's keys could not be read: ${(err as Error).message}` };
  }
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = b64url(parts[2]);
  const good = candidates.some((jwk) => {
    if (jwk.kty !== alg.kty || (jwk.alg && jwk.alg !== header.alg) || (jwk.use && jwk.use !== "sig")) return false;
    let key: KeyObject;
    try {
      key = createPublicKey({ key: jwk, format: "jwk" });
    } catch {
      return false;
    }
    return verifySignature(alg.hash, data, alg.ec ? { key, dsaEncoding: "ieee-p1363" } : alg.pss ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : key, signature);
  });
  if (!good) return { ok: false, reason: "the ID token's signature is not the issuer's" };
  if (claims.iss !== config.issuer) return { ok: false, reason: "the ID token is from another issuer" };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(config.audience)) return { ok: false, reason: "the ID token is for another app" };
  const s = now / 1000;
  if (typeof claims.exp !== "number" || claims.exp + SKEW_S < s) return { ok: false, reason: "the ID token has expired" };
  if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > s) return { ok: false, reason: "the ID token is not valid yet" };
  const signedIn = signedInFrom(claims, config);
  if ("reason" in signedIn) return { ok: false, reason: signedIn.reason };
  return { ok: true, signedIn };
}
