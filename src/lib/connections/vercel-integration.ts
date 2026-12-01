import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afkOwnReady, afkOwnSecret, holdsAfkOwn, writeAfkOwn } from "../openbao";
import { SECRETS_DIR } from "../repo-path";
import { vercelOAuthStubFetch } from "./vercel-oauth-stub";

/**
 * afk's integration on Vercel (AFK-6275): the OAuth app a client's Vercel
 * team installs so afk delivers there as itself. Vercel has no service
 * account, and every access token it lets a person make acts as that
 * person, so afk never takes one: it reaches Vercel only with the token an
 * installation of this integration gives (`vercel-binding.ts`).
 *
 * Registering it is a person's act in Vercel's Integrations Console, once
 * per installation of afk, from the steps the Vercel card on All clients ›
 * Settings gives. The person pastes back its URL slug, client id and
 * client secret, which afk keeps among its own secrets, as it keeps the
 * GitHub reader App's, and never shows again.
 */

export const VERCEL_INTEGRATION_PATH = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "vercel-integration.json");

/** Where the real board keeps it: one field, `json`. */
export const VERCEL_INTEGRATION_REF = "openbao:afk/app/vercel";

/** Where Vercel sends the browser back once a team has installed the integration. */
export const VERCEL_CALLBACK_PATH = "/api/vercel/callback";

/** The callback's URL at the origin a request reached afk on: what the integration's redirect URL is, and what the token exchange names. */
export function vercelCallbackUrl(req: Request): string {
  const url = new URL(req.url);
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host).split(",")[0].trim();
  const proto = (req.headers.get("x-forwarded-proto") ?? url.protocol.replace(/:$/, "")).split(",")[0].trim();
  return `${proto}://${host}${VERCEL_CALLBACK_PATH}`;
}

export { VERCEL_SCOPES } from "./vercel-scopes";

/** What afk keeps. The client secret trades an installation's code for its token. */
export interface VercelIntegrationSecret {
  slug: string;
  clientId: string;
  clientSecret: string;
  createdAt: string;
}

/** The integration as a browser sees it: never its client id or secret. */
export interface VercelIntegrationPublic {
  slug: string;
  url: string;
}

/** A URL slug as Vercel takes one: lower-case letters, digits and hyphens. */
export const VERCEL_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** The integration's page on Vercel. */
export function vercelIntegrationUrl(slug: string): string {
  return `https://vercel.com/integrations/${encodeURIComponent(slug)}`;
}

/** Vercel's Integrations Console, where a person registers the integration: on the same site as its page. */
export const VERCEL_CONSOLE_URL = new URL("/dashboard/integrations/console", vercelIntegrationUrl("afk")).href;

export function publicVercelIntegration(i: VercelIntegrationSecret): VercelIntegrationPublic {
  return { slug: i.slug, url: vercelIntegrationUrl(i.slug) };
}

/**
 * The name, and URL slug, the card suggests: `afk-` and the first label of
 * this afk's host that isn't `afk`, so two installations of afk suggest
 * different ones. Vercel takes a slug only once, so the person may use
 * another and type it back.
 */
export function suggestedVercelSlug(host: string): string {
  const labels = host
    .toLowerCase()
    .replace(/:\d+$/, "")
    .split(".")
    .map((l) => l.replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, ""))
    .filter((l) => l && l !== "afk" && l !== "www");
  const first = labels[0];
  return first && !/^\d+$/.test(first) ? `afk-${first}`.slice(0, 64).replace(/-+$/, "") : "afk";
}

function parse(json: string): VercelIntegrationSecret | null {
  const parsed = JSON.parse(json) as VercelIntegrationSecret;
  return parsed.slug && parsed.clientId && parsed.clientSecret ? parsed : null;
}

/**
 * The integration, or null where afk has none. On the real board it is read
 * from afk's own secrets in memory, and throws while OpenBao has not given
 * them up yet.
 */
export function readVercelIntegration(file = VERCEL_INTEGRATION_PATH): VercelIntegrationSecret | null {
  if (file === VERCEL_INTEGRATION_PATH && holdsAfkOwn()) {
    const held = afkOwnSecret(VERCEL_INTEGRATION_REF);
    return held?.json ? parse(held.json) : null;
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
  try {
    return parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  } catch {
    return null;
  }
}

/** `readVercelIntegration`, once afk's own secrets are loaded. */
export async function readVercelIntegrationReady(): Promise<VercelIntegrationSecret | null> {
  if (holdsAfkOwn()) await afkOwnReady();
  return readVercelIntegration();
}

/** Written whole and renamed into place at mode 600, or into OpenBao on the real board. */
export async function writeVercelIntegration(i: VercelIntegrationSecret, file = VERCEL_INTEGRATION_PATH): Promise<void> {
  if (file === VERCEL_INTEGRATION_PATH && holdsAfkOwn()) {
    await writeAfkOwn("app/vercel", { json: JSON.stringify(i) });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(i, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/**
 * Whether Vercel is the tier's stand-in here (`vercel-oauth-stub.ts`): on
 * the integration tier and in the suite, as every `stub://` is, and nowhere
 * else. There, Connect Vercel returns straight to the callback.
 */
export function vercelStubbed(): boolean {
  return process.env.AFK_TIER === "1" || !!process.env.VITEST;
}

const API = "https://api.vercel.com";

/**
 * How long one call to Vercel may take, and how long a whole read may take:
 * a person's GET and the callback answer well inside the door's 15 s cut
 * (Verification standard 2.33), in words, rather than the door's plain 504.
 */
export const VERCEL_CALL_MS = 5_000;
export const VERCEL_READ_MS = 10_000;

/** Said where a call ran out of its time. */
export const VERCEL_SLOW = "Vercel didn't answer in time";

/** Why a call to Vercel ended without an answer: it ran out of time, or never reached Vercel. */
export class VercelUnanswered extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VercelUnanswered";
  }
}

// The suite swaps Vercel for one that never answers, with bounds of its own; nothing else does.
const g = globalThis as unknown as { __afkVercelFetch?: { fetch: typeof fetch; callMs: number } | null };

export function setVercelFetchForTests(f: { fetch: typeof fetch; callMs: number } | null): void {
  g.__afkVercelFetch = f;
}

/**
 * One call to Vercel's API: its status and its parsed body. The stand-in
 * answers it where Vercel is stubbed. It ends at `VERCEL_CALL_MS`, or at
 * `by` where that comes sooner, throwing `VercelUnanswered`.
 */
export async function vercelCall<T>(method: string, apiPath: string, init: { token?: string; form?: Record<string, string>; by?: number } = {}): Promise<{ status: number; data: T }> {
  const test = g.__afkVercelFetch;
  const ms = Math.min(test?.callMs ?? VERCEL_CALL_MS, init.by !== undefined ? init.by - Date.now() : Infinity);
  if (ms <= 0) throw new VercelUnanswered(VERCEL_SLOW);
  const go = test?.fetch ?? (vercelStubbed() ? vercelOAuthStubFetch : fetch);
  let res: Response;
  try {
    res = await go(`${vercelStubbed() ? "stub://vercel" : API}${apiPath}`, {
      method,
      signal: AbortSignal.timeout(ms),
      headers: {
        accept: "application/json",
        "user-agent": "afk",
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
    });
  } catch (e) {
    const name = (e as Error).name;
    throw new VercelUnanswered(name === "TimeoutError" || name === "AbortError" ? VERCEL_SLOW : `afk couldn't reach Vercel (${(e as Error).message})`);
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

/** What Vercel said, in a line, without anything it echoed back that could be a token. */
export function vercelSaid(r: { status: number; data: unknown }): string {
  const d = r.data as { error?: { message?: string } | string; error_description?: string; message?: string } | null;
  const said = typeof d?.error === "object" ? d.error?.message : (d?.error_description ?? d?.message ?? (typeof d?.error === "string" ? d.error : null));
  return `${r.status}${said ? ` ${String(said).slice(0, 200)}` : ""}`;
}

/** Every project an installation's token reaches on its team, page by page, by name, each call ending by `by` where it is given. */
export async function vercelProjects(token: string, teamId: string, by?: number): Promise<{ id: string; name: string }[]> {
  const all: { id: string; name: string }[] = [];
  let until: number | null = null;
  for (let page = 0; page < 100; page++) {
    const q: URLSearchParams = new URLSearchParams({ teamId, limit: "100", ...(until !== null ? { until: String(until) } : {}) });
    const r: { status: number; data: { projects?: { id: string; name: string }[]; pagination?: { next?: number | null } } } = await vercelCall<{ projects?: { id: string; name: string }[]; pagination?: { next?: number | null } }>("GET", `/v9/projects?${q}`, { token, by });
    if (r.status !== 200) throw new Error(`Vercel said ${vercelSaid(r)} to reading the team's projects`);
    for (const p of r.data?.projects ?? []) all.push({ id: p.id, name: p.name });
    until = r.data?.pagination?.next ?? null;
    if (until === null) return all.sort((a, b) => a.name.localeCompare(b.name));
  }
  throw new Error("Vercel listed more than 10,000 projects");
}
