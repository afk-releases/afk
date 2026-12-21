import { atl, atlDownload, atlRead, atlError, atlUpload, siteAlone, siteOf, whoIs, type AtlassianUser } from "./atlassian";
import { sizeWords } from "../wiki-attachments/limits";
import { storageMarkdown, storagePlain } from "./confluence-storage";
import { ConnectionRefused, type ConnectionAdapter, type ConnectionContext, type WikiAttachment, type WikiAttachmentFile, type WikiFilters, type WikiHit, type PublishPort, type WikiPage, type WikiPort, type WikiReadPort } from "./types";

/**
 * Confluence's wiki adapter (AFK-2652), as afk's service account or a
 * person's API token (AFK-9813) in one space, the connection's place
 * (`harbour-foods.atlassian.net/PAY`). It writes through the v1 REST API,
 * since a service account's token with classic scopes is refused by v2
 * (AFK-2648).
 *
 * afk creates its pages under a parent, updates only a page Confluence
 * records the connection's own account as having created, and reads any page in the
 * space. A page's body is plain text, kept as paragraphs in Confluence's
 * storage format.
 */

const API = "confluence" as const;

type Content = {
  id: string;
  title: string;
  type?: string;
  container?: { id?: string; title?: string; type?: string };
  extensions?: { mediaType?: string; fileSize?: number };
  space?: { key?: string };
  version?: { number: number; when?: string };
  history?: { createdBy?: AtlassianUser };
  body?: { storage?: { value?: string } };
  ancestors?: { id: string; title: string }[];
  metadata?: { mediaType?: string; labels?: { results?: { name: string; prefix?: string }[] } };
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
  const r = await atl<AtlassianUser>(ctx, API, "GET", "/user/current");
  if (r.status !== 200) throw atlError(API, "Asking Confluence who this key belongs to failed", r);
  return r.data;
}

/** A page in the connection's space, refused where it is in another: a connection reaches its own. */
async function pageIn(ctx: ConnectionContext, id: string, expand: string): Promise<Content> {
  const { key } = siteOf(ctx.place);
  if (!/^\d+$/.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
  const r = await atl<Content>(ctx, API, "GET", `/content/${id}?expand=${expand}`);
  if (r.status === 404) throw new ConnectionRefused(`There is no page ${id} afk can see in ${key}.`);
  if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
  if (r.data.space?.key?.toUpperCase() !== key.toUpperCase()) throw new ConnectionRefused(`Page ${id} is outside space ${key}, so afk didn't reach it.`);
  return r.data;
}

/** The parent a page goes under: a page's id, or a page's title in the space. */
async function parentId(ctx: ConnectionContext, parent: string): Promise<string> {
  const { key } = siteOf(ctx.place);
  const named = parent.trim();
  if (/^\d+$/.test(named)) return (await pageIn(ctx, named, "space")).id;
  const r = await atl<{ results: Content[] }>(
    ctx,
    API,
    "GET",
    `/content?type=page&spaceKey=${encodeURIComponent(key)}&title=${encodeURIComponent(named)}&limit=2`,
  );
  if (r.status !== 200) throw atlError(API, `Finding the page ${named} in ${key} failed`, r);
  const page = r.data.results[0];
  if (!page) throw new ConnectionRefused(`There is no page titled ${named} in ${key} for afk to write under.`);
  return page.id;
}

function urlOf(ctx: ConnectionContext, page: Content): string {
  if (page._links?.base && page._links.webui) return `${page._links.base}${page._links.webui}`;
  const { site, key } = siteOf(ctx.place);
  return `https://${site}/wiki/spaces/${key}/pages/${page.id}`;
}

const wiki: WikiPort = {
  async putPage(ctx, page) {
    const { key } = siteOf(ctx.place);
    const ancestors = [{ id: await parentId(ctx, page.parent) }];
    const body = { storage: { value: storageOf(page.body), representation: "storage" } };
    if (!page.id) {
      const r = await atl<Content>(ctx, API, "POST", "/content", { type: "page", title: page.title, space: { key }, ancestors, body });
      if (r.status !== 200) throw atlError(API, `Writing the page ${page.title} in ${key} failed`, r);
      return { id: r.data.id, url: urlOf(ctx, r.data) };
    }
    const held = await pageIn(ctx, page.id, "space,version,history");
    const afk = await me(ctx);
    if (!afk.accountId || held.history?.createdBy?.accountId !== afk.accountId) {
      throw new ConnectionRefused(`Page ${page.id} is not one afk made, so afk didn't change it.`);
    }
    const r = await atl<Content>(ctx, API, "PUT", `/content/${page.id}`, {
      id: page.id,
      type: "page",
      title: page.title,
      space: { key },
      ancestors,
      version: { number: (held.version?.number ?? 1) + 1 },
      body,
    });
    if (r.status !== 200) throw atlError(API, `Updating page ${page.id} failed`, r);
    return { id: r.data.id, url: urlOf(ctx, r.data) };
  },
  async readPage(ctx, id) {
    const page = await pageIn(ctx, id, "space,body.storage");
    return { title: page.title, body: storageMarkdown(page.body?.storage?.value ?? "", { space: page.space?.key }) };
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

/** A page's labels as its readers see them under it: `global` and `team`, never one person's `my` (AFK-10335). */
export function labelsOf(page: Content): string[] {
  return (page.metadata?.labels?.results ?? []).filter((l) => l.name && (l.prefix ?? "global") !== "my").map((l) => l.name);
}

function spaceOfHit(hit: Hit): string {
  return hit.content?.space?.key ?? /\/spaces\/([^/]+)/.exec(hit.resultGlobalContainer?.displayUrl ?? "")?.[1] ?? "";
}

function pageUrl(site: string, base: string | undefined, page: { id: string; space: string; webui?: string }): string {
  if (base && page.webui) return `${base}${page.webui}`;
  return `https://${site}/wiki/spaces/${page.space}/pages/${page.id}`;
}

/**
 * Reading Confluence for every session of its client (AFK-9816), on the v1
 * REST API (AFK-2648 found v2 refusing a service account's classic scopes):
 * a CQL search held to the spaces named, and one page as markdown with the
 * pages under it (AFK-10318), each with when it last changed, and the page
 * with its version, the pages above it and its labels (AFK-10335). A page in another space is answered as `outside`: only
 * its space and title are read, never its text.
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
      `/search?cql=${encodeURIComponent(cql)}&limit=${limit}&expand=content.space,content.version`,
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
    const r = await atl<Content>(ctx, API, "GET", `/content/${id}?expand=space`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    return { id: r.data.id, title: r.data.title, space: r.data.space?.key ?? "" };
  },
  async page(ctx, which, spaces): Promise<WikiPage | { outside: string; title: string } | null> {
    const site = siteAlone(ctx.place);
    // The page's space is read first, with no body, so a page outside the spaces has none of its text read.
    let page: Content | undefined;
    if ("id" in which) {
      if (!/^\d+$/.test(which.id)) throw new ConnectionRefused(`${which.id} is not a Confluence page's id.`);
      const r = await atl<Content>(ctx, API, "GET", `/content/${which.id}?expand=space`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw atlError(API, `Reading page ${which.id} failed`, r);
      page = r.data;
    } else {
      if (!SPACE_KEY.test(which.space)) throw new ConnectionRefused(`${which.space} is not a Confluence space's key.`);
      const r = await atl<{ results: Content[] }>(
        ctx,
        API,
        "GET",
        `/content?type=page&spaceKey=${encodeURIComponent(which.space)}&title=${encodeURIComponent(which.title)}&expand=space&limit=2`,
      );
      if (r.status !== 200) throw atlError(API, `Finding the page ${which.title} in ${which.space} failed`, r);
      page = r.data.results?.[0];
      if (!page) return null;
    }
    const space = page.space?.key ?? "";
    if (!spaces.some((k) => k.toUpperCase() === space.toUpperCase())) return { outside: space, title: page.title };
    const [body, kids, files] = await Promise.all([
      atl<Content>(ctx, API, "GET", `/content/${page.id}?expand=body.storage,version,ancestors,metadata.labels`),
      atl<{ results?: Content[]; _links?: { next?: string } }>(ctx, API, "GET", `/content/${page.id}/child/page?limit=100`),
      atl<{ results?: Content[]; _links?: { next?: string } }>(ctx, API, "GET", `/content/${page.id}/child/attachment?limit=100`),
    ]);
    if (body.status !== 200) throw atlError(API, `Reading page ${page.id} failed`, body);
    if (kids.status !== 200) throw atlError(API, `Listing the pages under ${page.id} failed`, kids);
    if (files.status !== 200) throw atlError(API, `Listing the files on ${page.id} failed`, files);
    const changedAt = isoTime(body.data.version?.when);
    return {
      id: page.id,
      title: page.title,
      space,
      text: storageMarkdown(body.data.body?.storage?.value ?? "", { space }),
      url: pageUrl(site, page._links?.base, { id: page.id, space, webui: page._links?.webui }),
      version: body.data.version?.number ?? 1,
      ...(changedAt ? { changedAt } : {}),
      ancestors: (body.data.ancestors ?? []).map((a) => a.title),
      labels: labelsOf(body.data),
      children: (kids.data.results ?? []).map((c) => ({ id: c.id, title: c.title })),
      moreChildren: !!kids.data._links?.next,
      attachments: (files.data.results ?? []).slice(0, 100).map(attachmentOf),
      moreAttachments: !!files.data._links?.next,
    };
  },
  async attachment(ctx, which, spaces): Promise<WikiAttachmentFile | { outside: string; page: string; name: string } | null> {
    // The file's metadata, never its bytes, then its page's space, read before anything more of it.
    let file: Content | undefined;
    let pageId: string;
    if ("id" in which) {
      if (!ATTACHMENT_ID.test(which.id)) throw new ConnectionRefused(`${which.id} is not a Confluence attachment's id.`);
      const r = await atl<Content>(ctx, API, "GET", `/content/${which.id}?expand=container`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw atlError(API, `Reading attachment ${which.id} failed`, r);
      if (r.data.type !== "attachment" || !r.data.container?.id) return null;
      file = r.data;
      pageId = r.data.container.id;
    } else {
      if (!/^\d+$/.test(which.page)) throw new ConnectionRefused(`${which.page} is not a Confluence page's id.`);
      pageId = which.page;
    }
    const p = await atl<Content>(ctx, API, "GET", `/content/${pageId}?expand=space`);
    if (p.status === 404) return null;
    if (p.status !== 200) throw atlError(API, `Reading page ${pageId} failed`, p);
    const space = p.data.space?.key ?? "";
    const name = file?.title ?? ("name" in which ? which.name : "");
    if (!spaces.some((k) => k.toUpperCase() === space.toUpperCase())) return { outside: space, page: p.data.title, name };
    if (!file) {
      const r = await atl<{ results?: Content[] }>(ctx, API, "GET", `/content/${pageId}/child/attachment?filename=${encodeURIComponent(name)}&limit=1`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw atlError(API, `Finding ${name} on page ${pageId} failed`, r);
      file = r.data.results?.find((f) => f.title === name);
      if (!file) return null;
    }
    return { ...attachmentOf(file), page: { id: pageId, title: p.data.title }, space };
  },
  async download(ctx, file, maxBytes) {
    return atlDownload(ctx, API, `/content/${file.page.id}/child/attachment/${file.id}/download`, { file: file.name, maxBytes, tooBig: (n) => sizeWords(file.name, n) });
  },
};

/** An attachment's id, as v1 gives it: `att` and digits. */
const ATTACHMENT_ID = /^(att)?\d+$/;

function attachmentOf(c: Content): WikiAttachment {
  const size = c.extensions?.fileSize;
  return { id: c.id, name: c.title, mediaType: c.extensions?.mediaType ?? c.metadata?.mediaType ?? "", size: typeof size === "number" ? size : null };
}

/** Refuses a place whose space or parent isn't one Confluence could name, before anything is sent (AFK-14487). */
export function checkPlace(space: string, parent: string): void {
  if (!SPACE_KEY.test(space)) throw new ConnectionRefused(`${space} is not a Confluence space's key.`);
  if (!PAGE_ID.test(parent)) throw new ConnectionRefused(`${parent} is not a Confluence page's id.`);
}

/** A page as v1 gives one with its version: who made that version is `version.by`. */
type Versioned = Content & { version?: { number: number; when?: string; by?: AtlassianUser } };

/** A page's version as publishing reads it: its number, and who made it and when. */
function versionOf(page: Versioned): { version: number; by: string | null; at: string | null } {
  const v = page.version;
  const by = v?.by ? (v.by.displayName ?? v.by.publicName ?? null) : null;
  return { version: v?.number ?? 1, by, at: isoTime(v?.when) ?? null };
}

/**
 * Publishing an artefact's version (AFK-14487), on the v1 REST API as afk's
 * own pages are written, at the site the connection reaches. The place is
 * the artefact's own, a space and a page under it, checked here against
 * what the key sees: no list of allowed spaces, since the account's own
 * permissions bound it. It deletes nothing.
 */
const publish: PublishPort = {
  async parent(ctx, space, parent) {
    checkPlace(space, parent);
    const s = await atl(ctx, API, "GET", `/space/${encodeURIComponent(space)}`);
    if (s.status === 404) throw new ConnectionRefused(`Confluence has no space ${space} that afk's account can see.`);
    if (s.status !== 200) throw atlError(API, `Reading space ${space} failed`, s);
    const p = await atl<Content>(ctx, API, "GET", `/content/${parent}?expand=space`);
    if (p.status === 404) throw new ConnectionRefused(`There is no page ${parent} afk's account can see in ${space}.`);
    if (p.status !== 200) throw atlError(API, `Reading page ${parent} failed`, p);
    if (p.data.space?.key?.toUpperCase() !== space.toUpperCase()) throw new ConnectionRefused(`Page ${parent} is in space ${p.data.space?.key ?? "another"}, not ${space}.`);
    return { title: p.data.title };
  },
  async page(ctx, id) {
    if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
    const r = await atl<Versioned>(ctx, API, "GET", `/content/${id}?expand=space,version`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    return { ...versionOf(r.data), space: r.data.space?.key ?? "", url: urlOf(ctx, r.data) };
  },
  async body(ctx, id, maxBytes) {
    if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
    const tooBig = (n: number) => `Page ${id} answered with ${n} bytes, past the ${maxBytes} afk reads back, so afk didn't read it.`;
    const r = await atlRead<Content>(ctx, API, `/content/${id}?expand=body.storage`, { maxBytes, tooBig });
    if (r.status === 404) return null;
    if (r.status !== 200) throw atlError(API, `Reading page ${id} failed`, r);
    return r.data.body?.storage?.value ?? "";
  },
  async create(ctx, page) {
    const r = await atl<Versioned>(ctx, API, "POST", "/content", {
      type: "page",
      title: page.title,
      space: { key: page.space },
      ancestors: [{ id: page.parent }],
      body: { storage: { value: page.body, representation: "storage" } },
    });
    if (r.status !== 200) throw atlError(API, `Making the page ${page.title} in ${page.space}`, r);
    return { id: r.data.id, version: r.data.version?.number ?? 1, url: urlOf(ctx, r.data) };
  },
  async update(ctx, page) {
    const r = await atl<Versioned>(ctx, API, "PUT", `/content/${page.id}`, {
      id: page.id,
      type: "page",
      title: page.title,
      space: { key: page.space },
      ancestors: [{ id: page.parent }],
      version: { number: page.version },
      body: { storage: { value: page.body, representation: "storage" } },
    });
    if (r.status !== 200) throw atlError(API, `Writing page ${page.id}`, r);
    return { version: r.data.version?.number ?? page.version, url: urlOf(ctx, r.data) };
  },
  async attach(ctx, pageId, file) {
    const r = await atlUpload(ctx, API, `/content/${pageId}/child/attachment`, { name: file.name, bytes: file.bytes, type: "image/png" });
    if (r.status !== 200) throw atlError(API, `Attaching ${file.name} to page ${pageId}`, r);
  },
};

/** Confluence: afk's service account, or a person's API token (AFK-9813), in one space. */
export const confluenceAdapter: ConnectionAdapter = {
  tool: "confluence",
  capabilities: { identity: true, confidential: null, publicTracker: null },
  async whoAmI(ctx) {
    const who = await whoIs(ctx, API, "/user/current", "Asking Confluence who this key belongs to failed");
    // The connection alone, at its site (AFK-9810): each use's check reads its space.
    if (!ctx.place.includes("/")) return who;
    const { key } = siteOf(ctx.place);
    const space = await atl(ctx, API, "GET", `/space/${encodeURIComponent(key)}`);
    if (space.status !== 200) throw new ConnectionRefused(`${who.name} can't see space ${key} (Confluence said ${space.status}): its admin adds it to the space.`);
    return who;
  },
  wiki,
  wikiRead,
  publish,
};
