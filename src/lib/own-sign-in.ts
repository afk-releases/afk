import { createHash, randomBytes } from "node:crypto";

/**
 * afk signs people in itself, where a hub has no door to do it (AFK-1210):
 * afk-integration on a hub, a whole hub in a virtual cluster in a cell, whose
 * routes hang off the cell's shared Gateway, where no sign-in policy of its
 * own can sit. Its identity provider's app is a public client (Entra's
 * "mobile and desktop" platform): the authorisation code flow with PKCE and
 * no client secret, so nothing in the environment can sign anyone in to
 * anything else.
 *
 * - **`/api/auth/sign-in`** keeps a state and a PKCE verifier in a short
 *   cookie and sends the browser to the provider.
 * - **`/api/auth/callback`** trades the code for an ID token and a refresh
 *   token, and keeps each in a cookie of its own: HttpOnly, Secure, Lax.
 * - **The gate** reads the ID token from its cookie as if the door had
 *   forwarded it, and verifies it exactly as it does the door's
 *   (`id-token.ts`), so a cookie a browser altered is refused. Once it has
 *   expired, the refresh token buys another; a page with neither goes back
 *   to the provider, and an API call is refused.
 *
 * On by `AFK_OIDC_OWN=1`, beside the same `AFK_OIDC_*` settings the door's
 * check reads. The door's route sets `x-afk-door: people` as the hub's door
 * does, and removes any ID token header a client sent.
 */

export const SIGN_IN_PATH = "/api/auth/sign-in";
export const CALLBACK_PATH = "/api/auth/callback";
export const ID_COOKIE = "afk-id";
export const REFRESH_COOKIE = "afk-refresh";
export const PENDING_COOKIE = "afk-sign-in";

/** Whether this afk signs people in itself. */
export function ownSignIn(env: Record<string, string | undefined> = process.env): boolean {
  return env.AFK_OIDC_OWN === "1";
}

/** Whether a path is one of the sign-in's own, which the gate lets through to start or finish a sign-in. */
export function isSignInPath(path: string): boolean {
  return path === SIGN_IN_PATH || path === CALLBACK_PATH;
}

interface Provider {
  authorization_endpoint: string;
  token_endpoint: string;
}

const g = globalThis as unknown as { __afkOwnSignIn?: Map<string, { at: number; provider: Provider }> };
const discovered = (g.__afkOwnSignIn ??= new Map());

export type FetchJson = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The provider's endpoints, from its discovery document, kept an hour. */
export async function provider(issuer: string, fetchJson: FetchJson = fetch, now = Date.now()): Promise<Provider> {
  const hit = discovered.get(issuer);
  if (hit && now - hit.at < 3600_000) return hit.provider;
  const res = await fetchJson(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`the identity provider's discovery document answered ${res.status}`);
  const doc = (await res.json()) as Partial<Provider>;
  if (!doc.authorization_endpoint || !doc.token_endpoint) throw new Error("the identity provider's discovery document names no authorisation or token endpoint");
  const p = { authorization_endpoint: doc.authorization_endpoint, token_endpoint: doc.token_endpoint };
  discovered.set(issuer, { at: now, provider: p });
  return p;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Only a path on this origin is somewhere to come back to. */
export function safeNext(next: string | null | undefined): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
}

export interface Pending {
  state: string;
  verifier: string;
  next: string;
}

/** Where to send the browser to sign in, and what the callback checks it against. */
export function startSignIn(p: Provider, cfg: { clientId: string; origin: string }, next: string): { url: string; pending: Pending } {
  const pending: Pending = { state: b64url(randomBytes(24)), verifier: b64url(randomBytes(32)), next: safeNext(next) };
  const url = new URL(p.authorization_endpoint);
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", `${cfg.origin}${CALLBACK_PATH}`);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", "openid profile email offline_access");
  url.searchParams.set("state", pending.state);
  url.searchParams.set("code_challenge", b64url(createHash("sha256").update(pending.verifier).digest()));
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.toString(), pending };
}

export function encodePending(p: Pending): string {
  return b64url(Buffer.from(JSON.stringify(p)));
}

export function decodePending(v: string | undefined): Pending | null {
  if (!v) return null;
  try {
    const p = JSON.parse(Buffer.from(v, "base64url").toString("utf8")) as Partial<Pending>;
    return typeof p.state === "string" && typeof p.verifier === "string" ? { state: p.state, verifier: p.verifier, next: safeNext(p.next) } : null;
  } catch {
    return null;
  }
}

export interface Tokens {
  idToken: string;
  refreshToken: string | null;
}

/** Trade a code, or a refresh token, at the provider's token endpoint: a public client, so no secret. */
export async function redeem(
  p: Provider,
  cfg: { clientId: string; origin: string },
  grant: { code: string; verifier: string } | { refreshToken: string },
  fetchJson: FetchJson = fetch,
): Promise<Tokens> {
  const form = new URLSearchParams({ client_id: cfg.clientId, scope: "openid profile email offline_access" });
  if ("code" in grant) {
    form.set("grant_type", "authorization_code");
    form.set("code", grant.code);
    form.set("code_verifier", grant.verifier);
    form.set("redirect_uri", `${cfg.origin}${CALLBACK_PATH}`);
  } else {
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", grant.refreshToken);
  }
  const res = await fetchJson(p.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { id_token?: string; refresh_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.id_token) {
    // The provider's own words name no secret; its first line is enough.
    const why = (body.error_description ?? body.error ?? `answered ${res.status}`).split("\n")[0].slice(0, 300);
    throw new Error(`the identity provider refused the sign-in: ${why}`);
  }
  return { idToken: body.id_token, refreshToken: body.refresh_token ?? null };
}

/** When a JWT expires, in ms, read without verifying it: only to decide whether to refresh. */
export function expiresAt(jwt: string): number | null {
  try {
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** The cookies a sign-in leaves: the ID token until it expires, the refresh token for 30 days. */
export function tokenCookies(t: Tokens, now = Date.now()): { name: string; value: string; maxAge: number }[] {
  const exp = expiresAt(t.idToken);
  const out = [{ name: ID_COOKIE, value: t.idToken, maxAge: Math.max(60, Math.floor(((exp ?? now + 3600_000) - now) / 1000)) }];
  if (t.refreshToken) out.push({ name: REFRESH_COOKIE, value: t.refreshToken, maxAge: 30 * 24 * 3600 });
  return out;
}

export const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/" };

/** The settings a sign-in needs, or why it can't start. */
export function signInConfig(env: Record<string, string | undefined> = process.env): { issuer: string; clientId: string; origin: string } | { missing: string } {
  const issuer = env.AFK_OIDC_ISSUER?.trim();
  const clientId = env.AFK_OIDC_CLIENT_ID?.trim();
  // The first, where a hub answers at a second name too (AFK-8628).
  const origin = env.AFK_BOARD_ORIGIN?.split(",")[0].trim().replace(/\/+$/, "");
  if (!issuer || !clientId || !origin) return { missing: "AFK_OIDC_ISSUER, AFK_OIDC_CLIENT_ID and AFK_BOARD_ORIGIN" };
  return { issuer, clientId, origin };
}

/**
 * The ID token afk's own sign-in keeps, from a request's Cookie header, for
 * the side port's upgrade (`pty-server.ts`), which has no proxy in front of
 * it: only where this afk signs people in itself, and only on the door's
 * people route. No refresh here: the board's next page load refreshes it.
 */
export function ownIdToken(headers: Record<string, string | string[] | undefined>): string | null {
  if (!ownSignIn() || String(headers["x-afk-door"] ?? "").trim() !== "people") return null;
  const cookie = [headers.cookie ?? []].flat().join("; ");
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === ID_COOKIE) return decodeURIComponent(rest.join("=")) || null;
  }
  return null;
}
