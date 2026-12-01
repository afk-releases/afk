import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchKeys } from "./id-token";

/**
 * The issuer's keys, their single flight and a failed refresh's mark are
 * kept once per process (AFK-7934, Verification standard 2.15): the proxy
 * and the terminal's server each load `id-token.ts` in a bundle of their
 * own. Loading it twice under `vi.resetModules` makes those two copies, and
 * a refresh one starts behind a look the other joins, as it reads the other's
 * failure. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

const ISSUER = "https://issuer.example/v2.0";
const CLIENT = "8e7d6c5b-4a39-4281-9f0e-a1b2c3d4e5f6";
const NOW = Date.parse("2026-10-16T12:00:00Z");
const LAPSED = NOW + 10 * 60_000 + 1000;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS = { keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "r1", alg: "RS256", use: "sig" }] };

function token(): string {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "r1", typ: "JWT" })).toString("base64url");
  const s = NOW / 1000;
  const body = Buffer.from(JSON.stringify({ iss: ISSUER, aud: CLIENT, iat: s - 60, nbf: s - 60, exp: LAPSED / 1000 + 3600, sub: "ada" })).toString("base64url");
  return `${head}.${body}.${sign("sha256", Buffer.from(`${head}.${body}`), rsa.privateKey).toString("base64url")}`;
}

/** A fetch that answers only when the test lets it, counting each call. */
function heldFetch() {
  const calls: ((ok: boolean) => void)[] = [];
  const fetch: FetchKeys = () => new Promise((resolve, reject) => void calls.push((ok) => (ok ? resolve(KEYS) : reject(new Error("issuer.example answered 503")))));
  return { fetch, calls };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

async function twoCopies() {
  vi.resetModules();
  const proxy = await import("./id-token");
  vi.resetModules();
  const terminal = await import("./id-token");
  expect(terminal.verifyIdToken).not.toBe(proxy.verifyIdToken);
  return { proxy, terminal };
}

describe("the issuer's keys, across bundles", () => {
  it("has one copy join the refresh the other started behind a look, and fetch inline once it failed", async () => {
    const { proxy, terminal } = await twoCopies();
    proxy.forgetKeys();
    const config = proxy.idTokenConfig({ AFK_OIDC_ISSUER: ISSUER, AFK_OIDC_CLIENT_ID: CLIENT, AFK_OIDC_JWKS_URI: "https://issuer.example/jwks" })!;
    expect((await proxy.verifyIdToken(token(), config, { fetchKeys: async () => KEYS, now: NOW })).ok).toBe(true);

    // The keep lapses: the proxy's look answers, with one refresh behind it, which the terminal's look joins.
    const behind = heldFetch();
    expect((await proxy.verifyIdToken(token(), config, { fetchKeys: behind.fetch, now: LAPSED })).ok).toBe(true);
    expect((await terminal.verifyIdToken(token(), config, { fetchKeys: behind.fetch, now: LAPSED + 1000 })).ok).toBe(true);
    expect(behind.calls).toHaveLength(1);

    // The refresh fails: the terminal's next look fetches and waits.
    behind.calls[0](false);
    await settle();
    const verdict = terminal.verifyIdToken(token(), config, { fetchKeys: behind.fetch, now: LAPSED + 2000 });
    await settle();
    expect(behind.calls).toHaveLength(2);
    // It waits on that fetch: a copy that missed the failure would answer at once from the lapsed keys.
    let answered = false;
    void verdict.then(() => (answered = true));
    await settle();
    expect(answered).toBe(false);
    behind.calls[1](true);
    expect((await verdict).ok).toBe(true);
    terminal.forgetKeys();
  });
});
