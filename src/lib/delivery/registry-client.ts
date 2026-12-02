import { createHash } from "node:crypto";
import { ACCEPT, DIGEST, Refused } from "./zot-copy";

/**
 * An outside OCI registry as the registry copy's process reaches it
 * (AFK-12419): HTTPS as OCI's distribution spec has it, signing in as the
 * registry asks. A 401's Bearer challenge is answered from the realm it
 * names, with the login and token as Basic auth, or with none for an
 * anonymous read; a Basic challenge with the login and token themselves.
 * Imports nothing of afk's store, as zot-copy.ts doesn't, so the copy's
 * bundle is these files and Node alone.
 */

/** The outside registry, as the copy reaches it: its base URL, the login it signs in as, and the token, which only this process holds. */
export interface Outside {
  /** `https://ghcr.io`; `http://127.0.0.1:<port>` for the suite's and the tier's stand-in. */
  url: string;
  /** What its log and its words call it: `ghcr.io`. */
  host: string;
  user: string | null;
  token: string | null;
}

/** A manifest as it is put: its bytes as read, its media type and its digest. */
export interface Manifest {
  body: Uint8Array;
  type: string;
  digest: string;
}

export const sha256 = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** A Bearer or Basic challenge, as a registry's 401 names it. */
function challenge(header: string | null): { scheme: "bearer" | "basic"; params: Record<string, string> } | null {
  const m = /^\s*(Bearer|Basic)\b(.*)$/i.exec(header ?? "");
  if (!m) return null;
  const params: Record<string, string> = {};
  for (const p of m[2].matchAll(/([A-Za-z]+)="([^"]*)"/g)) params[p[1].toLowerCase()] = p[2];
  return { scheme: m[1].toLowerCase() === "bearer" ? "bearer" : "basic", params };
}

/** What a fetch to the registry is: Node's own, which a test may stand in. */
export const deps: { fetch: typeof fetch } = { fetch: (...a) => fetch(...a) };

const withAuth = (headers: Record<string, string> | undefined, auth: string | null): Record<string, string> => ({ ...(headers ?? {}), ...(auth ? { Authorization: auth } : {}) });

/** The token a registry's realm answered, or why it gave none. */
async function tokenOf(r: Response, host: string, who: string, scope: string): Promise<string> {
  if (r.status === 401 || r.status === 403) throw new Refused(`${host} refused ${who} sign-in for ${scope} (${r.status})`);
  if (!r.ok) throw new Error(`${host}'s sign-in answered ${r.status}`);
  const j = (await r.json()) as { token?: string; access_token?: string };
  const t = j.token ?? j.access_token;
  if (!t) throw new Refused(`${host}'s sign-in answered no token`);
  return t;
}

export const withDigest = (loc: string, digest: string) => `${loc}${loc.includes("?") ? "&" : "?"}digest=${encodeURIComponent(digest)}`;

/** The outside registry, signed in per repository and action as its challenges ask. */
export class Registry {
  private bearer = new Map<string, string>();
  constructor(
    readonly o: Outside,
    /** Whether to read with no credential, as Verify does first. */
    readonly anonymous: boolean,
  ) {}

  private basic(): string | null {
    if (this.anonymous || !this.o.token) return null;
    return `Basic ${Buffer.from(`${this.o.user ?? "afk"}:${this.o.token}`).toString("base64")}`;
  }

  private async tokenFor(c: Record<string, string>, scope: string): Promise<string> {
    if (!c.realm) throw new Refused(`${this.o.host} asked for a sign-in naming no realm`);
    const u = new URL(c.realm);
    if (c.service) u.searchParams.set("service", c.service);
    u.searchParams.set("scope", scope);
    const r = await deps.fetch(u, { headers: withAuth({}, this.basic()), signal: AbortSignal.timeout(60_000) });
    return tokenOf(r, this.o.host, this.anonymous ? "an anonymous" : "the token's", scope);
  }

  /** The Authorization a 401's challenge asks for, or null where it can't be answered. */
  private async answer(r: Response, scope: string, push: boolean): Promise<string | null> {
    const c = challenge(r.headers.get("www-authenticate"));
    await r.arrayBuffer().catch(() => undefined);
    if (!c) return null;
    if (c.scheme === "basic") return this.basic();
    const t = await this.tokenFor(c.params, push || !c.params.scope ? scope : c.params.scope);
    this.bearer.set(scope, t);
    return `Bearer ${t}`;
  }

  abs(loc: string): string {
    return /^https?:\/\//.test(loc) ? loc : `${this.o.url}${loc.startsWith("/") ? "" : "/"}${loc}`;
  }

  /** A request to `<repo>`'s API, signed in for `push` or a pull alone; sent again once where the registry asks for a sign-in. */
  async req(repo: string, method: string, p: string, init: { headers?: Record<string, string>; body?: Uint8Array; push?: boolean } = {}): Promise<Response> {
    const scope = `repository:${repo}:${init.push ? "pull,push" : "pull"}`;
    const send = (auth: string | null) =>
      deps.fetch(this.abs(p), { method, headers: withAuth(init.headers, auth), body: init.body as BodyInit | undefined, redirect: "follow", signal: AbortSignal.timeout(300_000) });
    const kept = this.bearer.get(scope);
    const r = await send(kept ? `Bearer ${kept}` : null);
    if (r.status !== 401) return r;
    const auth = await this.answer(r, scope, !!init.push);
    return auth ? send(auth) : r;
  }

  /** The digest `<repo>:<ref>` reads at, or null where the registry holds no such manifest. */
  async tagged(repo: string, ref: string): Promise<string | null> {
    const r = await this.req(repo, "HEAD", `/v2/${repo}/manifests/${ref}`, { headers: { Accept: ACCEPT } });
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Refused(`${this.o.host} answered ${r.status} to a read of ${repo}:${ref}`);
    const said = r.headers.get("docker-content-digest");
    return said && DIGEST.test(said) ? said : this.hashed(repo, ref);
  }

  /** A manifest read whole and hashed, for a registry that names no digest on HEAD. */
  private async hashed(repo: string, ref: string): Promise<string> {
    const g = await this.req(repo, "GET", `/v2/${repo}/manifests/${ref}`, { headers: { Accept: ACCEPT } });
    if (g.status !== 200) throw new Refused(`${this.o.host} answered ${g.status} to a read of ${repo}:${ref}`);
    return sha256(new Uint8Array(await g.arrayBuffer()));
  }

  async holds(repo: string, digest: string): Promise<boolean> {
    const r = await this.req(repo, "HEAD", `/v2/${repo}/blobs/${digest}`, { push: true });
    return r.status === 200;
  }

  /** An upload begun in `repo`: where its bytes go. */
  async startUpload(repo: string): Promise<string> {
    const start = await this.req(repo, "POST", `/v2/${repo}/blobs/uploads/`, { headers: { "Content-Length": "0" }, push: true });
    const loc = start.headers.get("location");
    if (start.status !== 202 || !loc) throw new Refused(`${this.o.host} refused an upload to ${repo} (${start.status}): ${(await start.text()).slice(0, 300)}`);
    return this.abs(loc);
  }

  /** An upload finished with its last bytes, the whole blob's digest named. */
  async finishUpload(repo: string, loc: string, digest: string, data: Uint8Array = new Uint8Array()): Promise<void> {
    const done = await this.req(repo, "PUT", withDigest(loc, digest), { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(data.length) }, body: data, push: true });
    if (done.status !== 201) throw new Refused(`${this.o.host} refused to finish ${digest.slice(0, 19)} in ${repo} (${done.status}): ${(await done.text()).slice(0, 300)}`);
  }

  /** A blob put whole, as the index's small ones are. */
  async putBlob(repo: string, data: Uint8Array): Promise<void> {
    const digest = sha256(data);
    if (await this.holds(repo, digest)) return;
    await this.finishUpload(repo, await this.startUpload(repo), digest, data);
  }

  /** A manifest put at `ref` as the bytes it was read as, its digest read back where the registry names one. */
  async putManifest(repo: string, ref: string, m: Manifest): Promise<void> {
    const r = await this.req(repo, "PUT", `/v2/${repo}/manifests/${ref}`, { headers: { "Content-Type": m.type }, body: m.body, push: true });
    if (r.status !== 201 && r.status !== 200) throw new Refused(`${this.o.host} refused ${repo}:${ref.slice(0, 19)} (${r.status}): ${(await r.text()).slice(0, 300)}`);
    const said = r.headers.get("docker-content-digest");
    if (said && said !== m.digest) throw new Refused(`${this.o.host} stored ${repo}:${ref.slice(0, 19)} as ${said.slice(0, 19)}, not ${m.digest.slice(0, 19)}`);
  }
}
