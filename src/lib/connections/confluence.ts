import { atl, atlDownload, atlRead, atlError, atlUpload, siteAlone, siteOf, whoIs, type AtlassianUser } from "./atlassian";
import { sizeWords } from "../wiki-attachments/limits";
import { storageMarkdown, storagePlain } from "./confluence-storage";
import { ConnectionRefused, type ConnectionAdapter, type ConnectionContext, type WikiAttachment, type WikiAttachmentFile, type WikiFilters, type WikiHit, type PublishPort, type WikiPage, type WikiPort, type WikiReadPort } from "./types";

/**
 * Confluence's wiki adapter (AFK-2652), as afk's service account or a
 * person's API token (AFK-9813) in one space, the connection's place
 * (`harbour-foods.atlassian.net/PAY`). It reads and writes spaces, pages,
 * their labels, the pages above and under them and their files' metadata
 * through the v2 REST API, since Atlassian removes each v1 call that v2
 * has an act for (AFK-14883). v1 stays for the four acts v2 lacks: who the
 * key is (`/user/current`), CQL search, and a file's upload and download.
 *
 * v2 refuses a service account's token with classic scopes (AFK-2648), so
 * the check makes a v2 call and names the granular scopes a token needs
 * (`CONFLUENCE_SCOPES`).
 *
 * afk creates its pages under a parent, updates only a page Confluence
 * records the connection's own account as having created, and reads any page in the
 * space. A page's body is plain text, kept as paragraphs in Confluence's
 * storage format.
 */

const API = "confluence" as const;

/** A path on v1's REST API, kept only where v2 has no act (AFK-14883). */
const v1 = (path: string) => `/rest/api${path}`;
/** A path on v2's REST API. */
const v2 = (path: string) => `/api/v2${path}`;

/** The most a v2 list gives on one page, as Atlassian's v2 reference sets it: the fewest calls a list followed to its end takes. */
const MOST = 250;

/**
 * The granular scopes a service account's token needs (AFK-14883), each
 * named in Atlassian's v1 and v2 references for the calls this adapter makes.
 */
export const CONFLUENCE_SCOPES = [
  "read:content-details:confluence",
  "read:space:confluence",
  "read:page:confluence",
  "write:page:confluence",
  "read:hierarchical-content:confluence",
  "read:content.metadata:confluence",
  "read:attachment:confluence",
  "write:attachment:confluence",
  "read:user:confluence",
] as const;

/** A page or blog post as v2 gives one. */
type Page = {
  id: string;
  title: string;
  spaceId?: string;
  parentId?: string;
  authorId?: string;
  version?: { number: number; createdAt?: string; authorId?: string };
  body?: { storage?: { value?: string } };
  _links?: { base?: string; webui?: string };
};

/** A file as v2 gives one. */
type Attachment = { id: string; title: string; mediaType?: string; fileSize?: number; pageId?: string };

/** A list as v2 gives one: `_links.next` where there is more. */
type List<T> = { results?: T[]; _links?: { next?: string; base?: string } };

/** A content item as v1's search gives one. */
type Content = {
  id: string;
  title: string;
  type?: string;
  space?: { key?: string };
  version?: { number: number; when?: string };
  _links?: { base?: string; webui?: string };
};

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Text as Confluence's storage format: a paragraph per blank-line block, a line break per line. */
export function storageOf(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .filter((block) => block.trim())
    .map((block) => `<p>${block.split("\n").map(escape).join("<br />")}</p>`)
    .join("");
}

async function me(ctx: ConnectionContext): Promise<AtlassianUser> {
  const r = await atl<AtlassianUser>(ctx, API, "GET", v1("/user/current"));
  if (r.status !== 200) throw atlError(API, "Asking Confluence who this key belongs to failed", r);
  return r.data;
}

/**
 * The spaces of these keys that the key sees, by id (AFK-14883), in one
 * call. Each key goes as given and in capitals, since a key is matched as
 * sent and afk takes one in either.
 */
async function spacesOf(ctx: ConnectionContext, keys: string[]): Promise<Map<string, string>> {
  const asked = [...new Set(keys.filter((k) => SPACE_KEY.test(k)).flatMap((k) => [k, k.toUpperCase()]))];
  if (asked.length === 0) return new Map();
  const r = await atl<List<{ id: string | number; key: string }>>(ctx, API, "GET", v2(`/spaces?keys=${asked.map(encodeURIComponent).join(",")}&limit=${MOST}`));
  if (r.status !== 200) throw atlError(API, `Reading space ${keys.join(", ")} failed`, r);
  return new Map((r.data.results ?? []).map((s) => [String(s.id), s.key]));
}

/** The id of the space `key`, refused where the key sees no such space. */
async function spaceIdOf(ctx: ConnectionContext, key: string): Promise<string> {
  const id = idOfKey(await spacesOf(ctx, [key]), key);
  if (!id) throw new ConnectionRefused(`Confluence has no space ${key} that afk's account can see.`);
  return id;
}

/** The id `held` gives the space `key`, in any case. */
function idOfKey(held: Map<string, string>, key: string): string | undefined {
  return [...held].find(([, k]) => k.toUpperCase() === key.toUpperCase())?.[0];
}

/** A space's key by its id: what an answer `outside` names, and "" where the key can't read it. */
async function keyOf(ctx: ConnectionContext, spaceId: string | undefined): Promise<string> {
  if (!spaceId || !/^\d+$/.test(spaceId)) return "";
  const r = await atl<{ key?: string }>(ctx, API, "GET", v2(`/spaces/${spaceId}`));
  if (r.status === 404) return "";
  if (r.status !== 200) throw atlError(API, `Reading space ${spaceId} failed`, r);
  return r.data.key ?? "";
}

/** Who made a version, by the name Confluence shows, or null where it names nobody. */
async function nameOf(ctx: ConnectionContext, accountId: string | undefined): Promise<string | null> {
  if (!accountId) return null;
  const r = await atl<List<AtlassianUser>>(ctx, API, "POST", v2("/users-bulk"), { accountIds: [accountId] });
  if (r.status !== 200) throw atlError(API, "Reading who made the page's version failed", r);
  const user = r.data.results?.[0];
  return user?.displayName ?? user?.publicName ?? null;
}

/** A page in the connection's space, refused where it is in another: a connection reaches its own. */
async function pageIn(ctx: ConnectionContext, id: string, query = ""): Promise<Page> {
  const { key } = siteOf(ctx.place);
  if (!/^\d+$/.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
  const [r, held] = await Promise.all([atl<Page>(ctx, API, "GET", v2(`/pages/${id}${query}`)), spacesOf(ctx, [key])]);
  if (r.status === 404) throw new ConnectionRefused(`There is no page ${id} afk can see in ${key}.`);
  if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
  if (r.data.spaceId === undefined || r.data.spaceId !== idOfKey(held, key)) throw new ConnectionRefused(`Page ${id} is outside space ${key}, so afk didn't reach it.`);
  return r.data;
}

/**
 * The page titled `title` in the space `spaceId`, or none: the title matched whole, as Confluence's filter may not, so
 * the listing is followed page by page until the whole title turns up or the list ends.
 */
async function titled(ctx: ConnectionContext, spaceId: string, title: string, what: string): Promise<Page | undefined> {
  const path = v2(`/pages?space-id=${spaceId}&title=${encodeURIComponent(title)}&status=current&limit=${MOST}`);
  return (await everyPage<Page>(ctx, path, `Finding the page ${title} in ${what} failed`, (p) => p.title === title)).find((p) => p.title === title);
}

/**
 * Each page of a v2 list in turn (AFK-14883), following the cursor in `_links.next` to the list's end, or until
 * `enough` holds for an item: nothing is cut short with nothing said.
 */
async function everyPage<T>(ctx: ConnectionContext, first: string, what: string, enough: (item: T) => boolean = () => false): Promise<T[]> {
  const out: T[] = [];
  for (let path: string | undefined = first; path; ) {
    const r: { status: number; data: List<T> } = await atl(ctx, API, "GET", path);
    if (r.status !== 200) throw atlError(API, what, r);
    out.push(...(r.data.results ?? []));
    path = out.some(enough) ? undefined : r.data._links?.next?.replace(/^\/wiki/, "");
  }
  return out;
}

/** The parent a page goes under: a page's id, or a page's title in the space, with the space's id. */
async function parentOf(ctx: ConnectionContext, parent: string): Promise<{ id: string; spaceId: string }> {
  const { key } = siteOf(ctx.place);
  const named = parent.trim();
  if (/^\d+$/.test(named)) {
    const page = await pageIn(ctx, named);
    return { id: page.id, spaceId: page.spaceId! };
  }
  const spaceId = await spaceIdOf(ctx, key);
  const page = await titled(ctx, spaceId, named, key);
  if (!page) throw new ConnectionRefused(`There is no page titled ${named} in ${key} for afk to write under.`);
  return { id: page.id, spaceId };
}

function urlOf(ctx: ConnectionContext, page: { id: string; _links?: { base?: string; webui?: string } }): string {
  const { site, key } = siteOf(ctx.place);
  if (page._links?.webui) return `${page._links.base ?? `https://${site}/wiki`}${page._links.webui}`;
  return `https://${site}/wiki/spaces/${key}/pages/${page.id}`;
}

/** A page's body as v2 takes one. */
const storageBody = (value: string) => ({ representation: "storage", value });

const wiki: WikiPort = {
  async putPage(ctx, page) {
    const { key } = siteOf(ctx.place);
    const parent = await parentOf(ctx, page.parent);
    const body = storageBody(storageOf(page.body));
    if (!page.id) {
      const r = await atl<Page>(ctx, API, "POST", v2("/pages"), { spaceId: parent.spaceId, status: "current", title: page.title, parentId: parent.id, body });
      if (r.status !== 200) throw atlError(API, `Writing the page ${page.title} in ${key} failed`, r);
      return { id: r.data.id, url: urlOf(ctx, r.data) };
    }
    const [held, afk] = await Promise.all([pageIn(ctx, page.id), me(ctx)]);
    if (!afk.accountId || held.authorId !== afk.accountId) {
      throw new ConnectionRefused(`Page ${page.id} is not one afk made, so afk didn't change it.`);
    }
    const r = await atl<Page>(ctx, API, "PUT", v2(`/pages/${page.id}`), {
      id: page.id,
      status: "current",
      title: page.title,
      parentId: parent.id,
      version: { number: (held.version?.number ?? 1) + 1 },
      body,
    });
    if (r.status !== 200) throw atlError(API, `Updating page ${page.id} failed`, r);
    return { id: r.data.id, url: urlOf(ctx, r.data) };
  },
  async readPage(ctx, id) {
    const page = await pageIn(ctx, id, "?body-format=storage");
    return { title: page.title, body: storageMarkdown(page.body?.storage?.value ?? "", { space: siteOf(ctx.place).key }) };
  },
};

/** A space's key as Confluence takes one, so it can stand quoted in CQL. */
export const SPACE_KEY = /^[A-Za-z0-9_~-]{1,255}$/;

/**
 * A label a search may name (AFK-10336): a global label, or a team one under
 * its `team:` prefix, in letters, digits, `-`, `_` and `.`. A `my:` label is
 * one person's own, so it is never one; nor is anything holding a space, a
 * quote or a parenthesis.
 */
export const LABEL = /^(team:)?[\p{L}\p{N}_.-]{1,255}$/u;

/** A page's id: digits alone. */
export const PAGE_ID = /^\d{1,20}$/;

/** A day as `YYYY-MM-DD`, and a real one: 2026-02-30 is not. */
export function isDay(day: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Refuses a filter whose value fails its pattern: a label, a day or a page's id (AFK-10336). */
export function checkFilters(filters: WikiFilters): void {
  for (const label of filters.labels ?? []) if (!LABEL.test(label)) throw new ConnectionRefused(`${label} is not a Confluence label.`);
  if (filters.since !== undefined && !isDay(filters.since)) throw new ConnectionRefused(`${filters.since} is not a day written YYYY-MM-DD.`);
  if (filters.under !== undefined && !PAGE_ID.test(filters.under)) throw new ConnectionRefused(`${filters.under} is not a Confluence page's id.`);
}

/**
 * The CQL a search sends (AFK-10336), every clause afk's own: the spaces
 * always first, then the types, the words, and each filter, each value
 * matched to its pattern or quoted. A value that fails its pattern is
 * refused here too, so nothing a session wrote reaches Confluence as CQL.
 */
export function searchCql(keys: string[], query: string | null, filters: WikiFilters = {}): string {
  checkFilters(filters);
  const clauses = [`space in (${keys.map(cqlQuoted).join(", ")})`, filters.blogPosts ? "type in (page, blogpost)" : "type = page"];
  if (query) clauses.push(`text ~ ${cqlQuoted(query)}`);
  for (const label of filters.labels ?? []) clauses.push(`label = ${cqlQuoted(label)}`);
  if (filters.title !== undefined) clauses.push(`title = ${cqlQuoted(filters.title)}`);
  if (filters.since !== undefined) clauses.push(`lastmodified >= ${cqlQuoted(filters.since)}`);
  if (filters.under !== undefined) clauses.push(`ancestor = ${filters.under}`);
  return clauses.join(" AND ") + (filters.newestFirst ? " ORDER BY lastmodified DESC" : "");
}

/** A phrase quoted for CQL: its backslashes and quotes escaped. */
export function cqlQuoted(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A search's excerpt as text: Confluence marks each hit with `@@@hl@@@`, and may send markup. */
export function excerptText(raw: string): string {
  const text = storagePlain(raw.replace(/@@@(end)?hl@@@/g, ""));
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/** The content types a search keeps: pages, and blog posts where it asked for them. */
const TYPES = (filters: WikiFilters) => (filters.blogPosts ? ["page", "blogpost"] : ["page"]);

type Hit = { content?: Content & { type?: string }; title?: string; excerpt?: string; lastModified?: string; resultGlobalContainer?: { displayUrl?: string } };

/** A time Confluence sent, as an ISO time, or nothing where it sent none it could mean (AFK-10335). */
export function isoTime(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/** Labels as a page's readers see them under it: `global` and `team`, never one person's `my` (AFK-10335). */
export function labelsOf(labels: { name: string; prefix?: string }[]): string[] {
  return labels.filter((l) => l.name && (l.prefix ?? "global") !== "my").map((l) => l.name);
}

function spaceOfHit(hit: Hit): string {
  return hit.content?.space?.key ?? /\/spaces\/([^/]+)/.exec(hit.resultGlobalContainer?.displayUrl ?? "")?.[1] ?? "";
}

function pageUrl(site: string, base: string | undefined, page: { id: string; space: string; webui?: string }): string {
  if (base && page.webui) return `${base}${page.webui}`;
  return `https://${site}/wiki/spaces/${page.space}/pages/${page.id}`;
}

/** Whether `key` is one of `spaces`, in any case. */
const among = (spaces: string[], key: string) => spaces.some((k) => k.toUpperCase() === key.toUpperCase());

/** A page or blog post by its id, its body unread, and which v2 path it is under; null where neither is there. */
async function contentById(ctx: ConnectionContext, id: string): Promise<{ page: Page; kind: "pages" | "blogposts" } | null> {
  for (const kind of ["pages", "blogposts"] as const) {
    const r = await atl<Page>(ctx, API, "GET", v2(`/${kind}/${id}`));
    if (r.status === 200) return { page: r.data, kind };
    if (r.status !== 404) throw atlError(API, `Reading page ${id} failed`, r);
  }
  return null;
}

/** Every label on a page, its whole list followed (AFK-14883). */
const labelsOn = (ctx: ConnectionContext, kind: string, id: string) => everyPage<{ name: string; prefix?: string }>(ctx, v2(`/${kind}/${id}/labels?limit=${MOST}`), `Reading the labels on ${id} failed`);

/** The titles of the pages above a page, the root first: v2 gives their ids alone, so their titles come in one read. */
async function ancestorTitles(ctx: ConnectionContext, id: string): Promise<string[]> {
  const r = await atl<List<{ id: string; type?: string }>>(ctx, API, "GET", v2(`/pages/${id}/ancestors?limit=${MOST}`));
  if (r.status !== 200) throw atlError(API, `Reading the pages above ${id} failed`, r);
  const ids = (r.data.results ?? []).filter((a) => (a.type ?? "page") === "page").map((a) => String(a.id));
  if (ids.length === 0) return [];
  const pages = await atl<List<Page>>(ctx, API, "GET", v2(`/pages?id=${ids.join(",")}&limit=${MOST}`));
  if (pages.status !== 200) throw atlError(API, `Reading the pages above ${id} failed`, pages);
  const titles = new Map((pages.data.results ?? []).map((p) => [String(p.id), p.title]));
  return ids.flatMap((a) => (titles.has(a) ? [titles.get(a)!] : []));
}

/** A blog post has no pages under it: the answer a listing of them would give. */
const NONE = { status: 200, data: { results: [] } as List<{ id: string; title: string; type?: string }> };

/** A list of the pages under one: a blog post has none, so it reads none. */
const childrenOf = (ctx: ConnectionContext, kind: "pages" | "blogposts", id: string) =>
  kind === "pages" ? atl<List<{ id: string; title: string; type?: string }>>(ctx, API, "GET", v2(`/pages/${id}/direct-children?limit=100`)) : Promise.resolve(NONE);

/** An answer's body, or a refusal in `what`'s words where Confluence didn't answer 200. */
function answered<T>(r: { status: number; data: T }, what: string): T {
  if (r.status !== 200) throw atlError(API, what, r);
  return r.data;
}

/** A page in the spaces, read whole: its body, version, labels, the pages above and under it and its files, all at once. */
async function pageRead(ctx: ConnectionContext, found: { page: Page; kind: "pages" | "blogposts" }, space: string): Promise<WikiPage> {
  const { page, kind } = found;
  const [body, labels, kids, files, ancestors] = await Promise.all([
    atl<Page>(ctx, API, "GET", v2(`/${kind}/${page.id}?body-format=storage`)),
    labelsOn(ctx, kind, page.id),
    childrenOf(ctx, kind, page.id),
    atl<List<Attachment>>(ctx, API, "GET", v2(`/${kind}/${page.id}/attachments?limit=100`)),
    kind === "pages" ? ancestorTitles(ctx, page.id) : [],
  ]);
  const read = answered(body, `Reading page ${page.id} failed`);
  const under = answered(kids, `Listing the pages under ${page.id} failed`);
  const attached = answered(files, `Listing the files on ${page.id} failed`);
  const changedAt = isoTime(read.version?.createdAt);
  return {
    id: page.id,
    title: page.title,
    space,
    text: storageMarkdown(read.body?.storage?.value ?? "", { space }),
    url: pageUrl(siteAlone(ctx.place), `https://${siteAlone(ctx.place)}/wiki`, { id: page.id, space, webui: page._links?.webui }),
    version: read.version?.number ?? 1,
    ...(changedAt ? { changedAt } : {}),
    ancestors,
    labels: labelsOf(labels),
    children: (under.results ?? []).filter((c) => (c.type ?? "page") === "page").map((c) => ({ id: String(c.id), title: c.title })),
    moreChildren: !!under._links?.next,
    attachments: (attached.results ?? []).slice(0, 100).map(attachmentOf),
    moreAttachments: !!attached._links?.next,
  };
}

/** The page a read names, by id or by its title in a space, with the spaces held by id; null where the key sees none. */
async function named(ctx: ConnectionContext, which: { id: string } | { space: string; title: string }, spaces: string[]): Promise<{ found: { page: Page; kind: "pages" | "blogposts" }; held: Map<string, string> } | null> {
  if ("id" in which) {
    if (!PAGE_ID.test(which.id)) throw new ConnectionRefused(`${which.id} is not a Confluence page's id.`);
    const [found, held] = await Promise.all([contentById(ctx, which.id), spacesOf(ctx, spaces)]);
    return found && { found, held };
  }
  if (!SPACE_KEY.test(which.space)) throw new ConnectionRefused(`${which.space} is not a Confluence space's key.`);
  const held = await spacesOf(ctx, [...spaces, which.space]);
  const spaceId = idOfKey(held, which.space);
  const page = spaceId && (await titled(ctx, spaceId, which.title, which.space));
  return page ? { found: { page, kind: "pages" }, held } : null;
}

/**
 * Reading Confluence for every session of its client (AFK-9816): a CQL
 * search on v1, held to the spaces named, and on v2 one page as markdown
 * with the pages under it (AFK-10318), each with when it last changed,
 * and the page with its version, the pages above it and its labels
 * (AFK-10335). A page is held to the spaces by its space's id (AFK-14883).
 * A page in another space is answered as `outside`: only its space and
 * title are read, never its text.
 */
const wikiRead: WikiReadPort = {
  async search(ctx, spaces, query, limit, filters = {}): Promise<WikiHit[]> {
    const keys = spaces.filter((k) => SPACE_KEY.test(k));
    if (keys.length === 0) return [];
    const site = siteAlone(ctx.place);
    const cql = searchCql(keys, query, filters);
    const r = await atl<{ results?: Hit[]; _links?: { base?: string } }>(
      ctx,
      API,
      "GET",
      v1(`/search?cql=${encodeURIComponent(cql)}&limit=${limit}&expand=content.space,content.version`),
    );
    if (r.status !== 200) throw atlError(API, "Searching the wiki failed", r);
    const held = new Set(keys.map((k) => k.toUpperCase()));
    return (r.data.results ?? [])
      .filter((h) => h.content?.id && TYPES(filters).includes(h.content.type ?? "page") && held.has(spaceOfHit(h).toUpperCase()))
      .map((h) => {
        const space = spaceOfHit(h);
        const id = h.content!.id;
        const changedAt = isoTime(h.content!.version?.when ?? h.lastModified);
        return {
          id,
          title: h.content!.title ?? h.title ?? id,
          space,
          excerpt: excerptText(h.excerpt ?? ""),
          url: pageUrl(site, r.data._links?.base, { id, space, webui: h.content!._links?.webui }),
          ...(changedAt ? { changedAt } : {}),
          type: h.content!.type === "blogpost" ? ("blog post" as const) : ("page" as const),
        };
      });
  },
  async pageSpace(ctx, id) {
    if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
    const r = await atl<Page>(ctx, API, "GET", v2(`/pages/${id}`));
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    return { id: r.data.id, title: r.data.title, space: await keyOf(ctx, r.data.spaceId) };
  },
  async page(ctx, which, spaces): Promise<WikiPage | { outside: string; title: string } | null> {
    // The page's space is read first, with no body, so a page outside the spaces has none of its text read.
    const read = await named(ctx, which, spaces);
    if (!read) return null;
    const { page } = read.found;
    const space = read.held.get(page.spaceId ?? "");
    if (space === undefined || !among(spaces, space)) return { outside: space ?? (await keyOf(ctx, page.spaceId)), title: page.title };
    return await pageRead(ctx, read.found, space);
  },
  async attachment(ctx, which, spaces): Promise<WikiAttachmentFile | { outside: string; page: string; name: string } | null> {
    // The file's metadata, never its bytes, then its page's space, read before anything more of it.
    let file: Attachment | undefined;
    let pageId: string;
    if ("id" in which) {
      if (!ATTACHMENT_ID.test(which.id)) throw new ConnectionRefused(`${which.id} is not a Confluence attachment's id.`);
      const r = await atl<Attachment>(ctx, API, "GET", v2(`/attachments/${which.id}`));
      if (r.status === 404) return null;
      if (r.status !== 200) throw atlError(API, `Reading attachment ${which.id} failed`, r);
      if (!r.data.pageId) return null;
      file = r.data;
      pageId = String(r.data.pageId);
    } else {
      if (!PAGE_ID.test(which.page)) throw new ConnectionRefused(`${which.page} is not a Confluence page's id.`);
      pageId = which.page;
    }
    const [p, held] = await Promise.all([atl<Page>(ctx, API, "GET", v2(`/pages/${pageId}`)), spacesOf(ctx, spaces)]);
    if (p.status === 404) return null;
    if (p.status !== 200) throw atlError(API, `Reading page ${pageId} failed`, p);
    const space = held.get(p.data.spaceId ?? "");
    const name = file?.title ?? ("name" in which ? which.name : "");
    if (space === undefined || !among(spaces, space)) return { outside: space ?? (await keyOf(ctx, p.data.spaceId)), page: p.data.title, name };
    file ??= await fileNamed(ctx, pageId, name);
    return file ? { ...attachmentOf(file), page: { id: pageId, title: p.data.title }, space } : null;
  },
  async download(ctx, file, maxBytes) {
    return atlDownload(ctx, API, v1(`/content/${file.page.id}/child/attachment/${file.id}/download`), { file: file.name, maxBytes, tooBig: (n) => sizeWords(file.name, n) });
  },
};

/** The file named `name` on a page, or none. */
async function fileNamed(ctx: ConnectionContext, pageId: string, name: string): Promise<Attachment | undefined> {
  const r = await atl<List<Attachment>>(ctx, API, "GET", v2(`/pages/${pageId}/attachments?filename=${encodeURIComponent(name)}&limit=1`));
  if (r.status === 404) return undefined;
  if (r.status !== 200) throw atlError(API, `Finding ${name} on page ${pageId} failed`, r);
  return r.data.results?.find((f) => f.title === name);
}

/** An attachment's id, as Confluence gives it: `att` and digits. */
const ATTACHMENT_ID = /^(att)?\d+$/;

function attachmentOf(a: Attachment): WikiAttachment {
  const size = a.fileSize;
  return { id: String(a.id), name: a.title, mediaType: a.mediaType ?? "", size: typeof size === "number" ? size : null };
}

/** Refuses a place whose space or parent isn't one Confluence could name, before anything is sent (AFK-14487). */
export function checkPlace(space: string, parent: string): void {
  if (!SPACE_KEY.test(space)) throw new ConnectionRefused(`${space} is not a Confluence space's key.`);
  if (!PAGE_ID.test(parent)) throw new ConnectionRefused(`${parent} is not a Confluence page's id.`);
}

/**
 * Publishing an artefact's version (AFK-14487), on the v2 REST API but for
 * a file's upload, which only v1 has (AFK-14883), at the site the
 * connection reaches. The place is the artefact's own, a space and a page
 * under it, checked here against what the key sees: no list of allowed
 * spaces, since the account's own permissions bound it. It deletes nothing.
 */
const publish: PublishPort = {
  async parent(ctx, space, parent) {
    checkPlace(space, parent);
    const [held, p] = await Promise.all([spacesOf(ctx, [space]), atl<Page>(ctx, API, "GET", v2(`/pages/${parent}`))]);
    const spaceId = idOfKey(held, space);
    if (!spaceId) throw new ConnectionRefused(`Confluence has no space ${space} that afk's account can see.`);
    if (p.status === 404) throw new ConnectionRefused(`There is no page ${parent} afk's account can see in ${space}.`);
    if (p.status !== 200) throw atlError(API, `Reading page ${parent} failed`, p);
    if (p.data.spaceId !== spaceId) throw new ConnectionRefused(`Page ${parent} is in space ${(await keyOf(ctx, p.data.spaceId)) || "another"}, not ${space}.`);
    return { title: p.data.title };
  },
  async page(ctx, id) {
    if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
    const r = await atl<Page>(ctx, API, "GET", v2(`/pages/${id}?include-version=true`));
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    const [space, by] = await Promise.all([keyOf(ctx, r.data.spaceId), nameOf(ctx, r.data.version?.authorId)]);
    return { version: r.data.version?.number ?? 1, by, at: isoTime(r.data.version?.createdAt) ?? null, space, url: urlOf(ctx, r.data) };
  },
  async handPage(ctx, id) {
    if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
    const r = await atl<Page & { createdAt?: string }>(ctx, API, "GET", v2(`/pages/${id}?include-version=true`));
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    const [space, createdBy, editedBy] = await Promise.all([keyOf(ctx, r.data.spaceId), nameOf(ctx, r.data.authorId), nameOf(ctx, r.data.version?.authorId)]);
    return {
      pageId: r.data.id,
      version: r.data.version?.number ?? 1,
      title: r.data.title,
      space,
      parent: r.data.parentId ?? null,
      createdBy,
      editedBy,
      editedAt: isoTime(r.data.version?.createdAt) ?? null,
      url: urlOf(ctx, r.data),
    };
  },
  async body(ctx, id, maxBytes) {
    if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
    const tooBig = (n: number) => `Page ${id} answered with ${n} bytes, past the ${maxBytes} afk reads back, so afk didn't read it.`;
    const r = await atlRead<Page>(ctx, API, v2(`/pages/${id}?body-format=storage`), { maxBytes, tooBig });
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    return r.data.body?.storage?.value ?? "";
  },
  async create(ctx, page) {
    const spaceId = await spaceIdOf(ctx, page.space);
    const r = await atl<Page>(ctx, API, "POST", v2("/pages"), { spaceId, status: "current", title: page.title, parentId: page.parent, body: storageBody(page.body) });
    if (r.status !== 200) throw atlError(API, `Making the page ${page.title} in ${page.space}`, r);
    return { id: r.data.id, version: r.data.version?.number ?? 1, url: urlOf(ctx, r.data) };
  },
  async update(ctx, page) {
    const r = await atl<Page>(ctx, API, "PUT", v2(`/pages/${page.id}`), {
      id: page.id,
      status: "current",
      title: page.title,
      parentId: page.parent,
      version: { number: page.version },
      body: storageBody(page.body),
    });
    if (r.status !== 200) throw atlError(API, `Writing page ${page.id}`, r);
    return { version: r.data.version?.number ?? page.version, url: urlOf(ctx, r.data) };
  },
  async attach(ctx, pageId, file) {
    const r = await atlUpload(ctx, API, v1(`/content/${pageId}/child/attachment`), { name: file.name, bytes: file.bytes, type: "image/png" });
    if (r.status !== 200) throw atlError(API, `Attaching ${file.name} to page ${pageId}`, r);
  },
};

/** The refusal of a token v2 turns away (AFK-14883): a service account's with classic scopes, as AFK-2648 found. */
export function scopeRefusal(name: string, r: { status: number; data: unknown }): string {
  return `${atlError(API, `${name}'s token can't read Confluence's v2 API`, r).message}. afk needs a token with Confluence's granular scopes: ${CONFLUENCE_SCOPES.join(", ")}.`;
}

/** Refuses what the check's v2 read says: a token v2 turns away, a failed read, or a space the key doesn't see. */
function checkSpaces(name: string, key: string | null, spaces: { status: number; data: List<{ key: string }> }): void {
  if (spaces.status === 401) throw new ConnectionRefused(scopeRefusal(name, spaces));
  const seen = answered(spaces, key ? `Reading space ${key} failed` : "Reading Confluence's spaces failed").results ?? [];
  if (key && !among(seen.map((s) => s.key), key)) throw new ConnectionRefused(`${name} can't see space ${key}: its admin adds it to the space.`);
}

/** Confluence: afk's service account, or a person's API token (AFK-9813), in one space. */
export const confluenceAdapter: ConnectionAdapter = {
  tool: "confluence",
  capabilities: { identity: true, confidential: null, publicTracker: null },
  async whoAmI(ctx) {
    // The connection alone, at its site (AFK-9810), still makes a v2 call, so a token v2 refuses with 401 is refused here: each use's check reads its space.
    const key = ctx.place.includes("/") ? siteOf(ctx.place).key : null;
    const [who, spaces] = await Promise.all([
      whoIs(ctx, API, v1("/user/current"), "Asking Confluence who this key belongs to failed"),
      atl<List<{ key: string }>>(ctx, API, "GET", v2(key ? `/spaces?keys=${[...new Set([key, key.toUpperCase()])].map(encodeURIComponent).join(",")}&limit=${MOST}` : "/spaces?limit=1")),
    ]);
    checkSpaces(who.name, key, spaces);
    return who;
  },
  wiki,
  wikiRead,
  publish,
};
