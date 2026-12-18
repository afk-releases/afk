// A hub's ID token, verified by afk's server itself (AFK-1036): real tokens
// signed here with keys of the test's own, the issuer's JWKS handed in as
// the fetch, and every claim shape the plan names — Entra's `oid` and app
// roles, Cognito's `cognito:groups` array, and a groups claim encoded in a
// string.

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetKeys, groupsOf, idTokenConfig, verifyIdToken, type FetchKeys, type IdTokenConfig } from "./id-token";
import { requestNote, stageMs, withRequestNote, type RequestNote } from "./request-note";

const ISSUER = "https://login.microsoftonline.com/3f6b2e1a-8c4d-4a7e-9b05-1d2c3e4f5a6b/v2.0";
const CLIENT = "8e7d6c5b-4a39-4281-9f0e-a1b2c3d4e5f6";
const NOW = Date.parse("2026-10-16T12:00:00Z");

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

function jwk(key: KeyObject, kid: string, alg: string) {
  return { ...key.export({ format: "jwk" }), kid, alg, use: "sig" };
}

const KEYS = { keys: [jwk(rsa.publicKey, "r1", "RS256"), jwk(ec.publicKey, "e1", "ES256")] };

function token(claims: Record<string, unknown>, opts: { alg?: string; kid?: string; key?: KeyObject } = {}) {
  const alg = opts.alg ?? "RS256";
  const head = Buffer.from(JSON.stringify({ alg, kid: opts.kid ?? (alg === "ES256" ? "e1" : "r1"), typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const data = Buffer.from(`${head}.${body}`);
  const key = opts.key ?? (alg === "ES256" ? ec.privateKey : rsa.privateKey);
  const sig = alg === "none" ? Buffer.alloc(0) : sign("sha256", data, alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key);
  return `${head}.${body}.${sig.toString("base64url")}`;
}

const s = NOW / 1000;
const base = { iss: ISSUER, aud: CLIENT, iat: s - 60, nbf: s - 60, exp: s + 3600 };

function config(more: Partial<IdTokenConfig> = {}): IdTokenConfig {
  return {
    ...idTokenConfig({ AFK_OIDC_ISSUER: ISSUER, AFK_OIDC_CLIENT_ID: CLIENT, AFK_OIDC_JWKS_URI: "https://keys.example/jwks" })!,
    ...more,
  };
}

let fetched = 0;
const fetchKeys = async () => {
  fetched++;
  return KEYS;
};

beforeEach(() => {
  forgetKeys();
  fetched = 0;
});

describe("verifyIdToken", () => {
  it("reads Entra's oid as the subject and its app roles as the groups", async () => {
    const entra = config({ subjectClaim: "oid", groupsClaim: "roles" });
    const t = token({ ...base, sub: "pairwise-per-app", oid: "c0ffee00-1234-4abc-8def-0123456789ab", tid: "3f6b2e1a", name: "Avery Quinn", preferred_username: "avery@acme.example", roles: ["afk.admin", "afk.prd-approver"] });
    expect(await verifyIdToken(t, entra, { fetchKeys, now: NOW })).toEqual({
      ok: true,
      signedIn: {
        issuer: ISSUER,
        subject: "c0ffee00-1234-4abc-8def-0123456789ab",
        name: "Avery Quinn",
        email: "avery@acme.example",
        groups: ["afk.admin", "afk.prd-approver"],
        // When they signed in, from `iat` (AFK-1037): what their groups are as of.
        signedInAt: new Date((base.iat as number) * 1000).toISOString(),
        // No `email_verified` claim, so no email a Guest's pending seat binds by (AFK-14304).
        verifiedEmail: null,
      },
    });
  });

  it("reads the email as verified only where the issuer says email_verified is true (AFK-14304)", async () => {
    const issuer = config({});
    const verified = await verifyIdToken(token({ ...base, sub: "m-1", email: "maria.costa@acme.example", email_verified: true }), issuer, { fetchKeys, now: NOW });
    expect(verified).toMatchObject({ ok: true, signedIn: { email: "maria.costa@acme.example", verifiedEmail: "maria.costa@acme.example" } });
    const unverified = await verifyIdToken(token({ ...base, sub: "m-2", email: "maria.costa@acme.example", email_verified: false }), issuer, { fetchKeys, now: NOW });
    expect(unverified).toMatchObject({ ok: true, signedIn: { email: "maria.costa@acme.example", verifiedEmail: null } });
  });

  it("reads Cognito's cognito:groups as an array, on an ES256 token", async () => {
    const cognito = config({ groupsClaim: "cognito:groups" });
    const t = token({ ...base, sub: "c-1", email: "sam@example.com", "cognito:groups": ["afk-admins", "afk-acme"] }, { alg: "ES256" });
    const v = await verifyIdToken(t, cognito, { fetchKeys, now: NOW });
    expect(v).toMatchObject({ ok: true, signedIn: { subject: "c-1", name: "sam@example.com", email: "sam@example.com", groups: ["afk-admins", "afk-acme"] } });
  });

  it("reads a groups claim encoded in a string, as JSON or delimited", async () => {
    const bridged = config({ groupsClaim: "custom:groups" });
    const json = token({ ...base, sub: "b-1", "custom:groups": JSON.stringify(["afk-admins", "afk-guardrails"]) });
    expect(await verifyIdToken(json, bridged, { fetchKeys, now: NOW })).toMatchObject({ ok: true, signedIn: { groups: ["afk-admins", "afk-guardrails"] } });
    const delimited = token({ ...base, sub: "b-1", "custom:groups": "afk-admins, afk-guardrails" });
    expect(await verifyIdToken(delimited, bridged, { fetchKeys, now: NOW })).toMatchObject({ ok: true, signedIn: { groups: ["afk-admins", "afk-guardrails"] } });
  });

  it("refuses a token another key signed, and one with no signature", async () => {
    const forged = token({ ...base, sub: "ada", name: "Ada" }, { key: other.privateKey });
    expect(await verifyIdToken(forged, config(), { fetchKeys, now: NOW })).toEqual({ ok: false, reason: "the ID token's signature is not the issuer's" });
    const unsigned = token({ ...base, sub: "ada" }, { alg: "none" });
    expect((await verifyIdToken(unsigned, config(), { fetchKeys, now: NOW })).ok).toBe(false);
    // A token whose claims were edited after signing.
    const good = token({ ...base, sub: "ada", name: "Ada" });
    const [h, , sig] = good.split(".");
    const edited = `${h}.${Buffer.from(JSON.stringify({ ...base, sub: "avery", name: "Avery" })).toString("base64url")}.${sig}`;
    expect((await verifyIdToken(edited, config(), { fetchKeys, now: NOW })).ok).toBe(false);
  });

  it("refuses another issuer, another app, an expired token and one not yet valid", async () => {
    const at = async (claims: Record<string, unknown>) => (await verifyIdToken(token({ ...base, sub: "ada", ...claims }), config(), { fetchKeys, now: NOW }));
    expect(await at({ iss: "https://elsewhere.example" })).toEqual({ ok: false, reason: "the ID token is from another issuer" });
    expect(await at({ aud: "another-app" })).toEqual({ ok: false, reason: "the ID token is for another app" });
    expect(await at({ aud: ["another-app", CLIENT] })).toMatchObject({ ok: true });
    expect(await at({ exp: s - 120 })).toEqual({ ok: false, reason: "the ID token has expired" });
    expect(await at({ nbf: s + 600 })).toEqual({ ok: false, reason: "the ID token is not valid yet" });
  });

  it("refuses a token naming no subject", async () => {
    expect(await verifyIdToken(token({ ...base, name: "Ada" }), config(), { fetchKeys, now: NOW })).toEqual({ ok: false, reason: "the ID token has no sub claim" });
  });

  it("holds the issuer's keys, and fetches again for a key id it doesn't hold", async () => {
    const t = token({ ...base, sub: "ada" });
    await verifyIdToken(t, config(), { fetchKeys, now: NOW });
    await verifyIdToken(t, config(), { fetchKeys, now: NOW + 1000 });
    expect(fetched).toBe(1);
    // A rotated key the held set lacks, past the refetch floor: fetched again.
    await verifyIdToken(token({ ...base, sub: "ada" }, { kid: "r2" }), config(), { fetchKeys, now: NOW + 60_000 });
    expect(fetched).toBe(2);
  });
});

/**
 * The keys kept past their ten minutes (AFK-7934): a look answers with them
 * while one fetch behind it reads them again, inside that fetch's 5 s, and
 * waits for a fetch of its own once that one has failed or outlived them
 * (the Security lead's answer: no key is trusted longer than before).
 */
describe("the issuer's keys, lapsed", () => {
  const LAPSED = NOW + 10 * 60_000 + 1000;
  const t = () => token({ ...base, exp: LAPSED / 1000 + 3600, sub: "ada" });

  /** A fetch that answers only when the test lets it, counting each call and what note it ran under. */
  function heldFetch() {
    const calls: { open: (ok: boolean) => void; note: RequestNote | undefined }[] = [];
    const fetch: FetchKeys = () =>
      new Promise((resolve, reject) => {
        calls.push({ note: requestNote(), open: (ok) => (ok ? resolve(KEYS) : reject(new Error("keys.example answered 503"))) });
      });
    return { fetch, calls };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("answers a look at a lapsed keep with the kept keys, one fetch behind it outside its note, joined by the next look", async () => {
    await verifyIdToken(t(), config(), { fetchKeys, now: NOW });
    const behind = heldFetch();
    const look = { statements: 0, bytes: null } as RequestNote;
    // The fetch never answers while the look waits: it answers at once.
    const v = await withRequestNote(look, () => verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED }));
    expect(v.ok).toBe(true);
    expect(behind.calls).toHaveLength(1);
    expect(behind.calls[0].note).toBeUndefined();
    expect(stageMs(look, "keys")).toBe(0);
    expect((await verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED + 2000 })).ok).toBe(true);
    expect(behind.calls).toHaveLength(1);
    // Once it answers, the keys are kept from its start: ten minutes more with no fetch.
    behind.calls[0].open(true);
    await settle();
    expect((await verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED + 9 * 60_000 })).ok).toBe(true);
    expect(behind.calls).toHaveLength(1);
  });

  it("has the next look fetch and wait once the fetch behind failed, and refuses where that fails too", async () => {
    await verifyIdToken(t(), config(), { fetchKeys, now: NOW });
    const behind = heldFetch();
    expect((await verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED })).ok).toBe(true);
    behind.calls[0].open(false);
    await settle();
    const look = { statements: 0, bytes: null } as RequestNote;
    const verdict = withRequestNote(look, () => verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED + 1000 }));
    await settle();
    expect(behind.calls).toHaveLength(2);
    expect(behind.calls[1].note).toBe(look);
    await new Promise((r) => setTimeout(r, 30));
    behind.calls[1].open(false);
    expect(await verdict).toEqual({ ok: false, reason: "the issuer's keys could not be read: keys.example answered 503" });
    expect(stageMs(look, "keys")).toBeGreaterThanOrEqual(25);
  });

  it("has a look wait for a fetch of its own once the fetch behind outlives its 5 s", async () => {
    await verifyIdToken(t(), config(), { fetchKeys, now: NOW });
    const behind = heldFetch();
    expect((await verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED })).ok).toBe(true);
    const verdict = verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED + 5000 });
    await settle();
    expect(behind.calls).toHaveLength(2);
    behind.calls[1].open(true);
    expect((await verdict).ok).toBe(true);
  });

  it("starts one fetch behind two looks at once", async () => {
    await verifyIdToken(t(), config(), { fetchKeys, now: NOW });
    const behind = heldFetch();
    const both = await Promise.all([
      verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED }),
      verifyIdToken(t(), config(), { fetchKeys: behind.fetch, now: LAPSED }),
    ]);
    expect(both.every((v) => v.ok)).toBe(true);
    expect(behind.calls).toHaveLength(1);
  });

  it("still fetches at once for a key id the lapsed keep lacks", async () => {
    await verifyIdToken(t(), config(), { fetchKeys, now: NOW });
    const v = await verifyIdToken(token({ ...base, exp: LAPSED / 1000 + 3600, sub: "ada" }, { kid: "r2" }), config(), { fetchKeys, now: LAPSED });
    expect(fetched).toBe(2);
    expect(v).toEqual({ ok: false, reason: "the ID token's signature is not the issuer's" });
  });
});

describe("groupsOf", () => {
  it("takes every shape, and nothing it can't read", () => {
    expect(groupsOf(["a", "b", "a"])).toEqual(["a", "b"]);
    expect(groupsOf('["a","b"]')).toEqual(["a", "b"]);
    expect(groupsOf("a;b", "delimited", ";")).toEqual(["a", "b"]);
    expect(groupsOf("[not json")).toEqual([]);
    expect(groupsOf(undefined)).toEqual([]);
    expect(groupsOf({ a: 1 })).toEqual([]);
    expect(groupsOf(["a"], "json")).toEqual([]);
  });
});

describe("idTokenConfig", () => {
  it("is null with no provider, and reads the claims the chart names", () => {
    expect(idTokenConfig({})).toBeNull();
    expect(
      idTokenConfig({
        AFK_OIDC_ISSUER: ISSUER,
        AFK_OIDC_CLIENT_ID: CLIENT,
        AFK_OIDC_JWKS_URI: "https://k",
        AFK_OIDC_SUBJECT_CLAIM: "oid",
        AFK_OIDC_EMAIL_CLAIM: "preferred_username,email",
        AFK_OIDC_GROUPS_CLAIM: "roles",
      }),
    ).toMatchObject({ subjectClaim: "oid", nameClaims: ["name"], emailClaims: ["preferred_username", "email"], groupsClaim: "roles", groupsFormat: "auto" });
  });
});
