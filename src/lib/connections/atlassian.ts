import { ConnectionRefused, OutcomeUnknown, ToolAnswered, type ConnectionContext, type WhoAmI } from "./types";

/**
 * What Jira's and Confluence's adapters share (AFK-2652): the site and key
 * a place names, how a call reaches the site, and who a user is.
 *
 * afk acts there as an Atlassian service account (AFK-2648), made for one
 * site by that site's admin and pasted into its connection, or with a
 * person's API token, named as theirs (AFK-9813). A service account's scoped
 * API token is sent as `Bearer` through `api.atlassian.com/ex/{jira|
 * confluence}/{cloudId}`, the cloud id read from the site's own
 * `/_edge/tenant_info`, which answers without a key. A person's `{ email,
 * token }` is sent as `Basic` to the site itself.
 */

export type AtlassianTool = "jira" | "confluence";

export type Fetch = typeof fetch;

// The suite swaps Atlassian for a fake; nothing else does.
const g = globalThis as unknown as { __afkAtlassianFetch?: Fetch | null; __afkAtlassianClouds?: Map<string, string>; __afkAtlassianBoundMs?: number | null };
const clouds = (g.__afkAtlassianClouds ??= new Map());

/**
 * How long one call waits for Atlassian. The identity check makes at most
 * three in a row (the cloud id, who the key is, the project or space), and
 * a person's Connect awaits it, so three bounds stay well inside the door's
 * 15 s cut (Verification standard 2.33).
 */
export const ATLASSIAN_BOUND_MS = 3_000;

export function setAtlassianFetchForTests(f: Fetch | null, boundMs: number | null = null): void {
  g.__afkAtlassianFetch = f;
  g.__afkAtlassianBoundMs = boundMs;
  clouds.clear();
}

/** The bound on one call, as the suite set it or `ATLASSIAN_BOUND_MS`. */
export const atlassianBoundMs = () => g.__afkAtlassianBoundMs ?? ATLASSIAN_BOUND_MS;

/** One fetch and its body, bounded together, a timeout said in words naming who didn't answer. */
async function atlFetch(url: string, init: RequestInit, who: string, cap?: ReadCap): Promise<{ status: number; text: string }> {
  const bound = atlassianBoundMs();
  try {
    const res = await (g.__afkAtlassianFetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(bound) });
    return { status: res.status, text: cap ? await cappedText(res, cap) : await res.text() };
  } catch (e) {
    const name = (e as Error).name;
    // A write may have been made all the same: its outcome is unknown (AFK-2655).
    if (name === "TimeoutError" || name === "AbortError") throw new OutcomeUnknown(`${who} didn't answer within ${bound / 1000} s, so afk stopped waiting.`);
    throw e;
  }
}

/** The most of an answer's body afk holds, and the words it refuses one past it in. */
export interface ReadCap {
  maxBytes: number;
  tooBig: (bytes: number) => string;
}

/** An answer's body as text, refused in `cap.tooBig`'s words as soon as it says or runs past `cap.maxBytes`, holding no more of it (AFK-14492). */
async function cappedText(res: Response, cap: ReadCap): Promise<string> {
  const stated = Number(res.headers.get("content-length") ?? NaN);
  if (stated > cap.maxBytes) {
    await res.body?.cancel();
    throw new ConnectionRefused(cap.tooBig(stated));
  }
  return res.body ? await readUnder(res.body.getReader(), cap) : "";
}

/** A body's text read as it arrives, abandoned once past `cap.maxBytes`. */
async function readUnder(reader: ReadableStreamDefaultReader<Uint8Array>, cap: ReadCap): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    total += next.value.byteLength;
    if (total > cap.maxBytes) {
      await reader.cancel();
      throw new ConnectionRefused(cap.tooBig(total));
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A place's site and key: `harbour-foods.atlassian.net/PAY`, as `readPlace` tidied it. */
export function siteOf(place: string): { site: string; key: string } {
  const [site, key] = place.split("/");
  if (!site || !key) throw new ConnectionRefused(`${place} is not a site and key.`);
  return { site, key };
}

/** A place's site: a connection's reach is the site alone (AFK-9810), a use's scope its site and key. */
export function siteAlone(place: string): string {
  const site = place.split("/")[0];
  if (!site) throw new ConnectionRefused(`${place} is not a site.`);
  return site;
}

/** The site's cloud id, which `api.atlassian.com` addresses it by. Kept for the process, since a site keeps its id. */
async function cloudIdOf(site: string): Promise<string> {
  const held = clouds.get(site);
  if (held) return held;
  const res = await atlFetch(`https://${site}/_edge/tenant_info`, { headers: { accept: "application/json" } }, site);
  let data: { cloudId?: string } | null = null;
  try {
    data = JSON.parse(res.text) as { cloudId?: string };
  } catch {}
  if (res.status !== 200 || !data?.cloudId) throw new ConnectionRefused(`${site} is not an Atlassian site afk can find (it said ${res.status}).`);
  clouds.set(site, data.cloudId);
  return data.cloudId;
}

/** How a credential is sent, and where. */
async function reach(ctx: ConnectionContext, tool: AtlassianTool): Promise<{ authorization: string; base: string }> {
  const site = siteAlone(ctx.place);
  const c = ctx.credential;
  const token = (c.token ?? c.value ?? (Object.keys(c).length === 1 ? Object.values(c)[0] : "") ?? "").trim();
  if (!token) throw new ConnectionRefused(c.email?.trim() ? "Paste the API token." : "Paste the service account's API token.");
  // Confluence's adapter names v1 (`/rest/api`) or v2 (`/api/v2`) on each call (AFK-14883).
  const path = tool === "jira" ? "/rest/api/3" : "/wiki";
  if (c.email?.trim()) {
    return { authorization: `Basic ${Buffer.from(`${c.email.trim()}:${token}`).toString("base64")}`, base: `https://${site}${path}` };
  }
  return { authorization: `Bearer ${token}`, base: `https://api.atlassian.com/ex/${tool}/${await cloudIdOf(site)}${path}` };
}

/** One call to Jira or Confluence: its status and its parsed body. */
export async function atl<T>(ctx: ConnectionContext, tool: AtlassianTool, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  return await atlCall<T>(ctx, tool, { method, path, body });
}

/** A GET whose answer is held to `cap`, refused in its words past it (AFK-14492): a page's body read back. */
export async function atlRead<T>(ctx: ConnectionContext, tool: AtlassianTool, path: string, cap: ReadCap): Promise<{ status: number; data: T }> {
  return await atlCall<T>(ctx, tool, { method: "GET", path, cap });
}

async function atlCall<T>(ctx: ConnectionContext, tool: AtlassianTool, { method, path, body, cap }: { method: string; path: string; body?: unknown; cap?: ReadCap }): Promise<{ status: number; data: T }> {
  const { authorization, base } = await reach(ctx, tool);
  const res = await atlFetch(`${base}${path}`, {
    method,
    headers: {
      accept: "application/json",
      // Names come back in the account's own language otherwise (a service
      // account made on a site set to Chinese files a Task as 任务), and the
      // agreement and the state mapping read English names.
      "accept-language": "en",
      authorization,
      "user-agent": "afk",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, tool === "jira" ? "Jira" : "Confluence", cap);
  const text = res.text;
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

/**
 * A file sent to Confluence as a form's one part (AFK-14487), as its
 * attachment calls take one, with the header that lets a call without a
 * browser's session through. The file is at most 2 MiB (an artefact's
 * diagram), so it goes within the bound one call gets.
 */
export async function atlUpload(ctx: ConnectionContext, tool: AtlassianTool, path: string, file: { name: string; bytes: Uint8Array; type: string }): Promise<{ status: number; data: unknown }> {
  const { authorization, base } = await reach(ctx, tool);
  const form = new FormData();
  form.append("file", new Blob([file.bytes as BlobPart], { type: file.type }), file.name);
  form.append("minorEdit", "true");
  const res = await atlFetch(
    `${base}${path}`,
    { method: "PUT", headers: { accept: "application/json", "accept-language": "en", authorization, "user-agent": "afk", "x-atlassian-token": "no-check" }, body: form },
    tool === "jira" ? "Jira" : "Confluence",
  );
  let data: unknown = res.text;
  try {
    data = res.text ? JSON.parse(res.text) : null;
  } catch {}
  return { status: res.status, data };
}

/**
 * How long a download from Confluence runs, every redirect and its body
 * together (AFK-10338): a file won't come within the 3 s bound a call
 * gets. A harness call over MCP is cut at 7 days (`MCP_CALL_TIMEOUT_MS` in
 * the runner), and a Kiro session's through `afk-tool` at its shell's
 * 120 s: this with the slot wait (60 s), the parse (20 s) and the two 3 s
 * reads before it stays inside the shorter.
 */
export const ATLASSIAN_DOWNLOAD_MS = 30_000;

/**
 * The most redirects a download follows. A download from Confluence
 * Cloud answers one redirect, to Atlassian's media host, which may send
 * one more to a signed address; five leaves room for a site's own move on
 * top, and stops a loop long before the download's bound would.
 */
const MOST_REDIRECTS = 5;

/** Whether a download follows a redirect to `url`: https, on a host under atlassian.com or atlassian.net. */
export function atlassianHost(url: URL): boolean {
  return url.protocol === "https:" && /(^|\.)atlassian\.(com|net)$/i.test(url.hostname) && !url.username && !url.password;
}

/**
 * A file's bytes from Jira or Confluence (AFK-10338), with the
 * connection's key. Redirects are followed by hand, only to an Atlassian
 * host (`atlassianHost`), and the key goes only to the host the call was
 * meant for: once a redirect leaves it, no later hop carries it. A body
 * past `maxBytes` is refused in `tooBig`'s words as soon as it says so or
 * passes it, holding no more of it. The whole download is bounded by
 * `ATLASSIAN_DOWNLOAD_MS`.
 */
export async function atlDownload(
  ctx: ConnectionContext,
  tool: AtlassianTool,
  path: string,
  o: { file: string; maxBytes: number; tooBig: (bytes: number) => string },
): Promise<Uint8Array> {
  const { authorization, base } = await reach(ctx, tool);
  const bound = g.__afkAtlassianBoundMs ?? ATLASSIAN_DOWNLOAD_MS;
  const signal = AbortSignal.timeout(bound);
  const name = tool === "jira" ? "Jira" : "Confluence";
  let url = new URL(`${base}${path}`);
  const home = url.host;
  let keyed = true;
  try {
    for (let hop = 0; ; hop++) {
      keyed = keyed && url.host === home;
      const res = await (g.__afkAtlassianFetch ?? fetch)(url.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { accept: "*/*", "user-agent": "afk", ...(keyed ? { authorization } : {}) },
      });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= MOST_REDIRECTS) throw new ConnectionRefused(`${name} redirected ${o.file} more than ${MOST_REDIRECTS} times, so afk stopped following it.`);
        const next = new URL(location, url);
        if (!atlassianHost(next)) throw new ConnectionRefused(`${name} sent afk to ${next.host || next.protocol} for ${o.file}, which isn't Atlassian's, so afk didn't follow.`);
        url = next;
        continue;
      }
      if (res.status !== 200) {
        const text = await res.text().catch(() => "");
        let data: unknown = text;
        try {
          data = JSON.parse(text);
        } catch {}
        throw atlError(tool, `Downloading ${o.file} failed`, { status: res.status, data });
      }
      const stated = Number(res.headers.get("content-length") ?? NaN);
      if (stated > o.maxBytes) {
        await res.body?.cancel();
        throw new ConnectionRefused(o.tooBig(stated));
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = res.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > o.maxBytes) {
          await reader.cancel();
          throw new ConnectionRefused(o.tooBig(total));
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.byteLength;
      }
      return out;
    }
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError") throw new ConnectionRefused(`${siteAlone(ctx.place)} didn't send ${o.file} within ${bound / 1000} s, so afk stopped waiting.`);
    throw e;
  }
}

/** What Atlassian said in an error's body: Jira's `errorMessages` and `errors`, Confluence v1's `message`, or v2's list of `errors` (AFK-14883). */
function saidOf(r: { data: unknown }): string {
  const d = (r.data ?? {}) as { message?: string; errorMessages?: string[]; errors?: Record<string, string> | { title?: string; detail?: string | null }[] };
  if (typeof d !== "object") return "";
  return [d.message, ...(d.errorMessages ?? []), ...errorsOf(d.errors)].filter(Boolean).join("; ");
}

function errorsOf(errors: Record<string, string> | { title?: string; detail?: string | null }[] | undefined): string[] {
  if (Array.isArray(errors)) return errors.map((e) => [e.title, e.detail].filter(Boolean).join(": "));
  return Object.entries(errors ?? {}).map(([k, v]) => `${k}: ${v}`);
}

/** An Atlassian error, said plainly. */
export function atlError(tool: AtlassianTool, what: string, r: { status: number; data: unknown }): Error {
  const said = saidOf(r);
  const name = tool === "jira" ? "Jira" : "Confluence";
  return new ToolAnswered(`${what}: ${name} said ${r.status}${said ? ` ${said}` : typeof r.data === "string" && r.data ? ` ${r.data.slice(0, 200)}` : ""}`, r.status);
}

/** A user as Jira's `/myself` and Confluence's `/user/current` give one. */
export interface AtlassianUser {
  accountId?: string;
  accountType?: string;
  displayName?: string;
  publicName?: string;
}

/**
 * Who a user is (AFK-9813): an `app` account (a service account, or an app's
 * own user) is afk's own kind, and an `atlassian` account a person, named as
 * theirs. A `customer` (a service desk's customer) isn't a member of the
 * site, so it can't read a project or space, and is refused by name.
 */
export function identityOf(user: AtlassianUser, site: string): WhoAmI {
  const name = user.displayName || user.publicName || user.accountId || "someone";
  if (user.accountType === "app") return { kind: "service", name };
  if (user.accountType === "customer") throw new ConnectionRefused(customerRefusal(name, site));
  return { kind: "atlassian", name };
}

/** The refusal of a service desk's customer (AFK-9813's words). */
export function customerRefusal(name: string, site: string): string {
  return `${name} is a customer of ${site}, not a member, so it can't read the project or space.`;
}

/**
 * Asking who the credential is (`/myself`, `/user/current`), refused in
 * words where the site turns a person's email and token away (AFK-9813):
 * Basic gets a bare 401 where the two don't belong together.
 */
export async function whoIs(ctx: ConnectionContext, tool: AtlassianTool, path: string, asking: string): Promise<WhoAmI> {
  const me = await atl<AtlassianUser>(ctx, tool, "GET", path);
  const site = siteAlone(ctx.place);
  if (me.status === 401 && ctx.credential.email?.trim()) {
    throw new ConnectionRefused(`${site} didn't accept that email and token together: ${saidOf(me) || `it said ${me.status}`}.`);
  }
  if (me.status !== 200) throw atlError(tool, asking, me);
  return identityOf(me.data, site);
}

/** Text as Atlassian Document Format, which Jira's v3 API takes: a paragraph per blank-line block, a hard break per line. */
export function adf(text: string): unknown {
  const paragraphs = text
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.split("\n"))
    .filter((lines) => lines.some((l) => l.length > 0))
    .map((lines) => ({
      type: "paragraph",
      content: lines.flatMap((line, i) => [...(i > 0 ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line }] : [])]),
    }));
  return { type: "doc", version: 1, content: paragraphs };
}

type AdfNode = { type?: string; text?: string; content?: AdfNode[]; attrs?: { text?: string; shortName?: string } };

/** Atlassian Document Format as text: what a comment says, whatever marks it carries. */
export function adfText(node: unknown): string {
  const walk = (n: AdfNode): string => {
    if (n.type === "text") return n.text ?? "";
    if (n.type === "hardBreak") return "\n";
    if (n.type === "mention") return n.attrs?.text ?? "";
    if (n.type === "emoji") return n.attrs?.shortName ?? "";
    const inner = (n.content ?? []).map(walk).join("");
    return ["paragraph", "heading", "codeBlock", "blockquote", "listItem", "rule"].includes(n.type ?? "") ? `${inner}\n\n` : inner;
  };
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  return walk(node as AdfNode)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
