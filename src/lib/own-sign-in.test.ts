import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CALLBACK_PATH,
  decodePending,
  encodePending,
  expiresAt,
  ID_COOKIE,
  isSignInPath,
  ownIdToken,
  provider,
  redeem,
  REFRESH_COOKIE,
  safeNext,
  signInConfig,
  startSignIn,
  tokenCookies,
  type FetchJson,
} from "./own-sign-in";

const P = { authorization_endpoint: "https://login.example/t/oauth2/v2.0/authorize", token_endpoint: "https://login.example/t/oauth2/v2.0/token" };
const CFG = { clientId: "client-1", origin: "https://integration-afk.cell.example" };

function jwt(claims: Record<string, unknown>): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part(claims)}.sig`;
}

function answering(status: number, body: unknown): { fetch: FetchJson; calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: status < 300, status, json: async () => body };
    },
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("afk's own sign-in (AFK-1210)", () => {
  it("sends the browser to the provider with a state and an S256 challenge of a verifier it keeps", () => {
    const { url, pending } = startSignIn(P, CFG, "/p/afk/backlog?x=1");
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe(P.authorization_endpoint);
    expect(u.searchParams.get("client_id")).toBe("client-1");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("redirect_uri")).toBe(`${CFG.origin}${CALLBACK_PATH}`);
    expect(u.searchParams.get("scope")).toBe("openid profile email offline_access");
    expect(u.searchParams.get("state")).toBe(pending.state);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("code_challenge")).toBe(createHash("sha256").update(pending.verifier).digest("base64url"));
    expect(pending.next).toBe("/p/afk/backlog?x=1");
    // Each sign-in its own.
    expect(startSignIn(P, CFG, "/").pending.state).not.toBe(pending.state);
  });

  it("comes back only to a path on its own origin", () => {
    expect(safeNext("/inbox")).toBe("/inbox");
    expect(safeNext("https://evil.example/")).toBe("/");
    expect(safeNext("//evil.example/")).toBe("/");
    expect(safeNext("/\\evil.example")).toBe("/");
    expect(safeNext(null)).toBe("/");
  });

  it("keeps what the callback checks in a cookie it can read back, and nothing it can't", () => {
    const { pending } = startSignIn(P, CFG, "/inbox");
    expect(decodePending(encodePending(pending))).toEqual(pending);
    expect(decodePending(Buffer.from(JSON.stringify({ ...pending, next: "https://evil.example" })).toString("base64url"))?.next).toBe("/");
    expect(decodePending("not base64 json")).toBeNull();
    expect(decodePending(undefined)).toBeNull();
  });

  it("trades a code as a public client: its verifier and redirect, and no secret", async () => {
    const { fetch, calls } = answering(200, { id_token: "id.t.k", refresh_token: "r1" });
    expect(await redeem(P, CFG, { code: "c1", verifier: "v1" }, fetch)).toEqual({ idToken: "id.t.k", refreshToken: "r1" });
    expect(calls[0].url).toBe(P.token_endpoint);
    const form = new URLSearchParams(String(calls[0].init?.body));
    expect(Object.fromEntries(form)).toEqual({
      client_id: "client-1",
      scope: "openid profile email offline_access",
      grant_type: "authorization_code",
      code: "c1",
      code_verifier: "v1",
      redirect_uri: `${CFG.origin}${CALLBACK_PATH}`,
    });
    expect(form.has("client_secret")).toBe(false);
  });

  it("refreshes with its refresh token, and says why the provider refused", async () => {
    const ok = answering(200, { id_token: "id.t.k" });
    expect(await redeem(P, CFG, { refreshToken: "r1" }, ok.fetch)).toEqual({ idToken: "id.t.k", refreshToken: null });
    expect(new URLSearchParams(String(ok.calls[0].init?.body)).get("grant_type")).toBe("refresh_token");
    const no = answering(400, { error: "invalid_grant", error_description: "AADSTS70008: The refresh token has expired.\nTrace ID: x" });
    await expect(redeem(P, CFG, { refreshToken: "r1" }, no.fetch)).rejects.toThrow("refused the sign-in: AADSTS70008: The refresh token has expired.");
  });

  it("reads the provider's endpoints from its discovery document, once an hour", async () => {
    const { fetch, calls } = answering(200, P);
    const issuer = "https://login.example/t-cache/v2.0";
    expect(await provider(issuer, fetch, 1_000)).toEqual(P);
    await provider(issuer, fetch, 2_000);
    expect(calls.map((c) => c.url)).toEqual([`${issuer}/.well-known/openid-configuration`]);
    await expect(provider("https://login.example/t-empty/v2.0", answering(200, {}).fetch)).rejects.toThrow(/names no authorisation or token endpoint/);
  });

  it("keeps the ID token until it expires and the refresh token for 30 days", () => {
    const now = 1_000_000_000_000;
    const id = jwt({ exp: now / 1000 + 3000 });
    expect(expiresAt(id)).toBe(now + 3_000_000);
    expect(tokenCookies({ idToken: id, refreshToken: "r" }, now)).toEqual([
      { name: ID_COOKIE, value: id, maxAge: 3000 },
      { name: REFRESH_COOKIE, value: "r", maxAge: 30 * 24 * 3600 },
    ]);
    expect(tokenCookies({ idToken: id, refreshToken: null }, now)).toHaveLength(1);
    expect(expiresAt("nonsense")).toBeNull();
  });

  it("hands the side port the cookie's ID token on the door's people route only, where afk signs people in", () => {
    const headers = { "x-afk-door": "people", cookie: `a=b; ${ID_COOKIE}=tok.en.x; c=d` };
    expect(ownIdToken(headers)).toBeNull();
    vi.stubEnv("AFK_OIDC_OWN", "1");
    expect(ownIdToken(headers)).toBe("tok.en.x");
    expect(ownIdToken({ ...headers, "x-afk-door": "machines" })).toBeNull();
    expect(ownIdToken({ "x-afk-door": "people" })).toBeNull();
  });

  it("names its own routes and the settings it needs", () => {
    expect(isSignInPath("/api/auth/sign-in")).toBe(true);
    expect(isSignInPath("/api/auth/callback")).toBe(true);
    expect(isSignInPath("/api/auth/other")).toBe(false);
    expect(signInConfig({})).toEqual({ missing: "AFK_OIDC_ISSUER, AFK_OIDC_CLIENT_ID and AFK_BOARD_ORIGIN" });
    expect(signInConfig({ AFK_OIDC_ISSUER: "i", AFK_OIDC_CLIENT_ID: "c", AFK_BOARD_ORIGIN: "https://b/" })).toEqual({ issuer: "i", clientId: "c", origin: "https://b" });
    expect(signInConfig({ AFK_OIDC_ISSUER: "i", AFK_OIDC_CLIENT_ID: "c", AFK_BOARD_ORIGIN: "https://b/,https://alias" })).toEqual({ issuer: "i", clientId: "c", origin: "https://b" });
  });
});
