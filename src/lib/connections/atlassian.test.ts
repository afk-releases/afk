import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Jira's and Confluence's adapters (AFK-2652), against an Atlassian fake:
 * who a key belongs to, a person's API token named as theirs and a
 * customer refused by name (AFK-9813); filing with the
 * agreement's issue type, fields and labels against the create screen;
 * the restricted security level, and its typed refusal where a project
 * offers none; comments and what moved since a look; the state mapping;
 * closing by transition; Confluence pages afk made under a parent; and the
 * same filing, commenting and pages through a person's token, sent as Basic
 * to the site itself.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-atlassian-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { setAtlassianFetchForTests, adf, adfText, ATLASSIAN_BOUND_MS, ATLASSIAN_DOWNLOAD_MS } = await import("./atlassian");
const { jiraAdapter, jiraStateOf, jiraRaw } = await import("./jira");
const { OutcomeUnknown, definiteRefusal } = await import("./types");
const { confluenceAdapter, storageOf } = await import("./confluence");
const { storageMarkdown } = await import("./confluence-storage");
const { wikiAddress } = await import("./confluence-url");
const { checkConnection, adapterFor, confidentialFiler } = await import("./check");
const { NoConfidentialRoute } = await import("./types");
type WikiPage = import("./types").WikiPage;

const SITE = "harbour-foods.atlassian.net";
const CLOUD = "c10ud-0000";
const JIRA = `https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3`;
const WIKI = `https://api.atlassian.com/ex/confluence/${CLOUD}/wiki`;
/** Confluence's v1 API, kept for the four acts v2 lacks, and its v2 API (AFK-14883). */
const V1 = `${WIKI}/rest/api`;
const V2 = `${WIKI}/api/v2`;
const AFK = { accountId: "afk-1", accountType: "app", displayName: "afk-payments" };
const SAM = { accountId: "sam-1", accountType: "atlassian", displayName: "Sam Okafor" };
const PAT = { accountId: "pat-1", accountType: "customer", displayName: "Pat Customer" };
const basic = (email: string, token: string) => `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
const SAMS = { email: "sam@harbour-foods.example", token: "sam-token" };

interface Fake {
  calls: { method: string; url: string; auth: string; lang: string; signal: boolean; body: any }[];
  /** Who each authorization header is. */
  users: Record<string, typeof AFK>;
  levels: { id: string; name: string }[];
  required: { fieldId: string; name: string }[];
  /** Issue types past the three every project here has. */
  moreTypes: { id: string; name: string }[];
  /** `theirs`: filed under another account, so `reporter = currentUser()` misses it (AFK-12404). */
  issues: { key: string; fields: any; comments: { author: { displayName: string }; body: unknown; created: string }[]; status: any; resolution: any; updated: string; links: any[]; theirs?: boolean; labels?: string[] }[];
  pages: { id: string; title: string; space: string; parent: string; version: number; createdBy: typeof AFK; by?: typeof AFK; storage: string; when?: string; labels?: { name: string; prefix: string }[]; type?: "blogpost" | "folder" }[];
  /** Whose tokens carry classic scopes alone, which v2 refuses (AFK-2648). */
  classic: Set<string>;
  /** A v2 path and query that answers 500, as a read Confluence fails. */
  broken?: string;
  transitions: any[];
  /** Files attached to pages (AFK-10338), and where each one's download redirects, if anywhere. */
  files: { id: string; page: string; title: string; mediaType: string; size: number; bytes: Buffer; redirect?: string }[];
}

let fake: Fake;
let clock = Date.parse("2026-11-04T09:00:00Z");
const at = () => new Date((clock += 60_000)).toISOString().replace("Z", "+0000");

const BEARER = "Bearer afk-token";
const ctx = (tool: "jira" | "confluence", place = `${SITE}/PAY`, credential: Record<string, string> = { value: "afk-token" }) => ({ tool, place, reach: place.split("/")[0], credential });

function json(status: number, data?: unknown): Response {
  return new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

const STATUS = {
  todo: { name: "To Do", statusCategory: { key: "new" } },
  done: { name: "Done", statusCategory: { key: "done" } },
  wont: { name: "Won't Do", statusCategory: { key: "done" } },
};

/** The page a GET asks for, held to the fake's own most per page. */
function window(path: string, most: number): { from: number; size: number } {
  const q = new URLSearchParams(path.split("?")[1] ?? "");
  return { from: Number(q.get("startAt") ?? 0), size: Math.min(Number(q.get("maxResults") ?? most), most) };
}

/** Atlassian's media host, where a download redirects, serving each file's bytes to a URL that carries its own token. */
const MEDIA = "https://api.media.atlassian.com";

async function handle(method: string, url: string, auth: string, body: any): Promise<Response> {
  if (url === `https://${SITE}/_edge/tenant_info`) return json(200, { cloudId: CLOUD });
  if (url.startsWith(`${MEDIA}/file/`)) {
    const file = fake.files.find((f) => url === `${MEDIA}/file/${f.id}/binary?token=media-token`);
    return file ? new Response(new Uint8Array(file.bytes), { status: 200 }) : json(404, { message: "No file" });
  }
  const who = fake.users[auth];
  const j = url.startsWith(JIRA) ? url.slice(JIRA.length) : url.startsWith(`https://${SITE}/rest/api/3`) ? url.slice(`https://${SITE}/rest/api/3`.length) : null;
  const w = url.startsWith(WIKI) ? url.slice(WIKI.length) : url.startsWith(`https://${SITE}/wiki/`) ? url.slice(`https://${SITE}/wiki`.length) : null;
  if (!who) return json(401, { message: "Client must be authenticated to access this resource." });
  if (j !== null) {
    const path = j.split("?")[0];
    if (path === "/myself") return json(200, who);
    if (path === "/project/PAY") return json(200, { key: "PAY", id: "10000" });
    if (path.startsWith("/project/")) return json(404, { errorMessages: ["No project could be found"] });
    if (path === "/issue/createmeta/PAY/issuetypes") {
      // A page at a time, as Jira gives it, of at most its maxResults of 50.
      const all = [{ id: "1", name: "Task" }, { id: "2", name: "缺陷", untranslatedName: "Bug" }, { id: "3", name: "Sub-task", subtask: true }, ...fake.moreTypes];
      const { from, size } = window(j, 50);
      return json(200, { issueTypes: all.slice(from, from + size), startAt: from, maxResults: size, total: all.length });
    }
    if (path.startsWith("/issue/createmeta/PAY/issuetypes/")) {
      const fields = [
          { fieldId: "summary", name: "Summary", required: true },
          { fieldId: "project", name: "Project", required: true },
          { fieldId: "issuetype", name: "Issue Type", required: true },
          { fieldId: "labels", name: "Labels", required: false, schema: { type: "array", items: "string" } },
          { fieldId: "components", name: "Components", required: false, schema: { type: "array", items: "component" }, allowedValues: [{ id: "c1", name: "api" }, { id: "c2", name: "web" }] },
          { fieldId: "customfield_10050", name: "Team", required: false, schema: { type: "option" }, allowedValues: [{ id: "o1", value: "Payments" }] },
          { fieldId: "priority", name: "Priority", required: true, hasDefaultValue: true, schema: { type: "priority" } },
          ...fake.required.map((r) => ({ ...r, required: true, schema: { type: "string" } })),
          ...(fake.levels.length ? [{ fieldId: "security", name: "Security Level", required: false, schema: { type: "securitylevel" }, allowedValues: fake.levels }] : []),
        ];
      const { from, size } = window(j, 50);
      return json(200, { startAt: from, maxResults: size, total: fields.length, fields: fields.slice(from, from + size) });
    }
    if (path === "/issue" && method === "POST") {
      const key = `PAY-${fake.issues.length + 1}`;
      fake.issues.push({ key, fields: body.fields, comments: [], status: STATUS.todo, resolution: null, updated: at(), links: [] });
      return json(201, { id: String(fake.issues.length), key });
    }
    const issue = fake.issues.find((i) => path.startsWith(`/issue/${i.key}/`));
    if (issue && path.endsWith("/comment") && method === "POST") {
      issue.comments.push({ author: { displayName: who.displayName }, body: body.body, created: at() });
      issue.updated = issue.comments.at(-1)!.created;
      return json(201, { id: "9" });
    }
    if (issue && path.endsWith("/comment")) {
      const { from, size } = window(j, 100);
      return json(200, { comments: issue.comments.slice(from, from + size), total: issue.comments.length, startAt: from });
    }
    if (issue && path.endsWith("/transitions") && method === "GET") return json(200, { transitions: fake.transitions });
    if (issue && path.endsWith("/transitions")) {
      const t = fake.transitions.find((x) => x.id === body.transition.id);
      issue.status = t.to;
      issue.resolution = body.fields?.resolution ?? null;
      issue.updated = at();
      return new Response(null, { status: 204 });
    }
    if (/^\/issue\/[A-Z]+-\d+$/.test(path) && method === "GET") {
      const one = fake.issues.find((i) => path === `/issue/${i.key}`);
      return one ? json(200, { key: one.key, fields: { status: one.status } }) : json(404, { errorMessages: ["Issue does not exist or you do not have permission to see it."] });
    }
    if (path === "/search/jql") {
      // As far as afk's JQL goes: afk's own by reporter, or by key, where Jira refuses a key it can't find; a label; open only.
      const named = /key in \(([^)]*)\)/.exec(body.jql)?.[1].split(", ").map((k: string) => k.replace(/"/g, ""));
      const missing = named?.find((k: string) => !fake.issues.some((i) => i.key === k));
      if (missing) return json(400, { errorMessages: [`An issue with key '${missing}' does not exist for field 'key'.`] });
      const label = /labels = "([^"]*)"/.exec(body.jql)?.[1];
      const found = fake.issues.filter(
        (i) =>
          (named ? named.includes(i.key) : !(body.jql.includes("reporter = currentUser()") && i.theirs)) &&
          (!label || (i.labels ?? []).includes(label)) &&
          (!body.jql.includes("statusCategory != Done") || i.status.statusCategory.key !== "done"),
      );
      const mine = found.map((i) => ({ key: i.key, fields: { status: i.status, resolution: i.resolution, updated: i.updated, issuelinks: i.links } }));
      const from = Number(body.nextPageToken ?? 0);
      const size = Math.min(body.maxResults ?? 50, 100);
      const isLast = from + size >= mine.length;
      return json(200, { issues: mine.slice(from, from + size), isLast, ...(isLast ? {} : { nextPageToken: String(from + size) }) });
    }
  }
  if (w !== null) {
    if (w.startsWith("/api/v2/")) return fake.classic.has(auth) ? json(401, { code: 401, message: "Unauthorized; scope does not match" }) : wikiV2(method, w.slice("/api/v2".length), body, who);
    if (w.startsWith("/rest/api/")) return wikiV1(method, w.slice("/rest/api".length), who);
  }
  return json(404, { message: `the fake has no ${method} ${url}` });
}

/** The spaces the fake's site holds, by id, as v2 names a space (AFK-14883). */
const SPACES = [
  { id: 10, key: "PAY", name: "Payments" },
  { id: 20, key: "OPS", name: "Operations" },
  { id: 30, key: "HR", name: "People" },
];
const spaceIdOf = (key: string) => String(SPACES.find((s) => s.key === key)?.id ?? "");

/**
 * Confluence's v1 API as Atlassian serves it now (AFK-14883): only the four
 * acts v2 has no equivalent for still answer, and every other path is gone.
 */
function wikiV1(method: string, rest: string, who: typeof AFK): Response {
  const [path, query = ""] = rest.split("?");
  const kept = method === "GET" ? keptV1(path, new URLSearchParams(query), who) : undefined;
  if (kept) return kept;
  gone.push(`${method} ${rest}`);
  return json(410, { statusCode: 410, message: "com.atlassian.confluence.api.service.exceptions.pagesmodes.GoneException: This deprecated endpoint has been removed." });
}

/** What the v1 calls still kept answer: who the key is, a CQL search and a file's bytes. */
function keptV1(path: string, q: URLSearchParams, who: typeof AFK): Response | undefined {
  if (path === "/user/current") return json(200, who);
  // CQL search (AFK-9816), as far as the read port's query goes: the spaces named, the text, and each filter (AFK-10336).
  if (path === "/search") return search(q);
  const download = /^\/content\/(\d+)\/child\/attachment\/([^/]+)\/download$/.exec(path);
  return download ? downloaded(download[1], download[2]) : undefined;
}

function downloaded(page: string, id: string): Response {
  const f = fake.files.find((x) => x.page === page && x.id === id);
  if (!f) return json(404, { message: "No file" });
  // Confluence answers with the media host's address, which carries its own token.
  if (f.redirect !== undefined) return new Response(null, { status: 302, headers: { location: f.redirect } });
  return new Response(new Uint8Array(f.bytes), { status: 200 });
}

function search(q: URLSearchParams): Response {
  const cql = q.get("cql") ?? "";
  const expand = (q.get("expand") ?? "").split(",");
  const quoted = (re: RegExp) => [...cql.matchAll(re)].map((m) => m[1].replace(/\\(.)/g, "$1"));
  const spaces = [...(/^space in \(([^)]*)\)/.exec(cql)?.[1] ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const text = quoted(/text ~ "((?:[^"\\]|\\.)*)"/g)[0] ?? "";
  const labels = quoted(/label = "((?:[^"\\]|\\.)*)"/g);
  const title = quoted(/title = "((?:[^"\\]|\\.)*)"/g)[0];
  const since = quoted(/lastmodified >= "((?:[^"\\]|\\.)*)"/g)[0];
  const ancestor = /ancestor = (\d+)/.exec(cql)?.[1];
  const blogs = cql.includes("type in (page, blogpost)");
  const beneath = (p: Fake["pages"][number]): boolean => {
    const parent = fake.pages.find((x) => x.id === p.parent);
    return p.parent === ancestor || (!!parent && beneath(parent));
  };
  const hits = fake.pages.filter(
    (p) =>
      spaces.includes(p.space) &&
      (blogs || p.type !== "blogpost") &&
      `${p.title} ${p.storage}`.toLowerCase().includes(text.toLowerCase()) &&
      labels.every((l) => p.labels?.some((x) => x.name === l)) &&
      (title === undefined || p.title === title) &&
      (since === undefined || (p.when ?? "") >= since) &&
      (ancestor === undefined || beneath(p)),
  );
  if (cql.endsWith(" ORDER BY lastmodified DESC")) hits.sort((a, b) => (b.when ?? "").localeCompare(a.when ?? ""));
  return json(200, {
    results: hits.slice(0, Number(q.get("limit") ?? 25)).map((p) => ({
      content: {
        id: p.id,
        title: p.title,
        type: p.type ?? "page",
        space: { key: p.space },
        ...(expand.includes("content.version") ? { version: { number: p.version, ...(p.when ? { when: p.when } : {}) } } : {}),
        _links: { webui: `/spaces/${p.space}/pages/${p.id}` },
      },
      title: p.title,
      excerpt: `@@@hl@@@${p.title}@@@endhl@@@ &amp; ${p.storage}`,
      ...(p.when ? { lastModified: p.when } : {}),
    })),
    _links: { base: `https://${SITE}/wiki` },
  });
}

/** One page of a v2 list, at most `limit` (25 unless asked), with `_links.next` carrying the cursor where more follow. */
function listed<T>(all: T[], path: string, q: URLSearchParams): Response {
  const from = Number(q.get("cursor") ?? 0);
  const limit = Number(q.get("limit") ?? 25);
  // The next page's link keeps every filter the first asked with, as v2's does.
  const more = new URLSearchParams(q);
  more.set("cursor", String(from + limit));
  const next = from + limit < all.length ? `/wiki/api/v2${path}?${more}` : undefined;
  return json(200, { results: all.slice(from, from + limit), _links: { ...(next ? { next } : {}), base: `https://${SITE}/wiki` } });
}

/** A page or blog post as v2 sends one: its space by id, who made it by account id, and its body only where asked (AFK-14883). */
function pageView(p: Fake["pages"][number], body: boolean) {
  return {
    id: p.id,
    status: "current",
    title: p.title,
    spaceId: spaceIdOf(p.space),
    ...(p.parent ? { parentId: p.parent, parentType: "page" } : {}),
    authorId: p.createdBy.accountId,
    version: { number: p.version, ...(p.when ? { createdAt: p.when } : {}), authorId: (p.by ?? p.createdBy).accountId },
    ...(body ? { body: { storage: { representation: "storage", value: p.storage } } } : {}),
    _links: { webui: `/spaces/${p.space}/pages/${p.id}`, tinyui: `/x/${p.id}` },
  };
}

const fileView = (f: Fake["files"][number]) => ({ id: f.id, status: "current", title: f.title, mediaType: f.mediaType, fileSize: f.size, pageId: f.page, downloadLink: `/download/attachments/${f.page}/${f.title}` });

const NOT_FOUND = () => json(404, { errors: [{ status: 404, code: "NOT_FOUND", title: "Not Found", detail: null }] });

/** What v2 answers at a path: a match of the path's pattern, the query, the body and who asks. */
type V2Route = [method: string, path: RegExp, answer: (m: RegExpExecArray, q: URLSearchParams, body: any, who: typeof AFK) => Response];

/** One page or blog post, as v2 names it by id: a page never at `/blogposts`, nor a blog post at `/pages`. */
const contentAt = (m: RegExpExecArray) => fake.pages.find((p) => p.id === m[2] && (p.type === "blogpost") === (m[1] === "blogposts"));

/** A part of a page or blog post, listed as v2 lists it, or 404 where there is no such page. */
const partOf = (list: (p: Fake["pages"][number], q: URLSearchParams) => unknown[]) => (m: RegExpExecArray, q: URLSearchParams) => {
  const page = contentAt(m);
  return page ? listed(list(page, q), m[0], q) : NOT_FOUND();
};

const above = (p: Fake["pages"][number]): Fake["pages"] => {
  const up = fake.pages.find((x) => x.id === p.parent);
  return up ? [...above(up), up] : [];
};

/** Confluence's v2 API, as far as afk's adapter goes (AFK-14883), from Atlassian's v2 OpenAPI document: one route a row. */
const V2_ROUTES: V2Route[] = [
  ["GET", /^\/spaces$/, (_m, q) => listed(SPACES.filter((s) => !q.get("keys") || q.get("keys")!.split(",").includes(s.key)), "/spaces", q)],
  ["GET", /^\/spaces\/(\d+)$/, (m) => {
    const space = SPACES.find((s) => String(s.id) === m[1]);
    return space ? json(200, space) : NOT_FOUND();
  }],
  ["POST", /^\/users-bulk$/, (_m, _q, body) => json(200, { results: Object.values(fake.users).filter((u) => body.accountIds.includes(u.accountId)) })],
  ["GET", /^\/pages$/, (_m, q) => listed(pagesListed(q), "/pages", q)],
  ["POST", /^\/pages$/, (_m, _q, body, who) => made(body, who)],
  ["GET", /^\/attachments\/([^/]+)$/, (m) => {
    const f = fake.files.find((x) => x.id === m[1]);
    return f ? json(200, fileView(f)) : NOT_FOUND();
  }],
  ["GET", /^\/(pages|blogposts)\/(\d+)\/labels$/, partOf((p) => p.labels ?? [])],
  ["GET", /^\/(pages|blogposts)\/(\d+)\/attachments$/, partOf((p, q) => fake.files.filter((f) => f.page === p.id && (!q.get("filename") || f.title === q.get("filename"))).map(fileView))],
  ["GET", /^\/(pages)\/(\d+)\/direct-children$/, partOf((p) => fake.pages.filter((c) => c.parent === p.id).map((c) => ({ id: c.id, status: "current", title: c.title, type: c.type ?? "page", spaceId: spaceIdOf(c.space) })))],
  // The pages above one, the root first, by id and type alone, as v2 gives them.
  ["GET", /^\/(pages)\/(\d+)\/ancestors$/, (m) => json(200, { results: above(contentAt(m)!).map((a) => ({ id: a.id, type: "page" })) })],
  ["GET", /^\/(pages|blogposts)\/(\d+)$/, (m, q) => {
    const page = contentAt(m);
    return page ? json(200, pageView(page, q.get("body-format") === "storage")) : NOT_FOUND();
  }],
  ["PUT", /^\/(pages)\/(\d+)$/, (m, _q, body, who) => written(contentAt(m), body, who)],
];

function wikiV2(method: string, rest: string, body: any, who: typeof AFK): Response {
  if (rest === fake.broken) return json(500, { errors: [{ status: 500, code: "INTERNAL_SERVER_ERROR", title: "Something went wrong" }] });
  const [path, query = ""] = rest.split("?");
  for (const [verb, pattern, answer] of V2_ROUTES) {
    const m = pattern.exec(path);
    if (m && verb === method) return answer(m, new URLSearchParams(query), body, who);
  }
  return NOT_FOUND();
}

/** A page v2 makes, in a space named by id. */
function made(body: any, who: typeof AFK): Response {
  const key = SPACES.find((s) => String(s.id) === body.spaceId)?.key;
  if (!key) return json(400, { errors: [{ status: 400, code: "INVALID_REQUEST_PARAMETER", title: "No such space" }] });
  const p = { id: String(500 + fake.pages.length), title: body.title, space: key, parent: body.parentId, version: 1, createdBy: who, storage: body.body.value };
  fake.pages.push(p);
  return json(200, pageView(p, true));
}

/** A page v2 writes again, only at the version after the one it stands at. */
function written(page: Fake["pages"][number] | undefined, body: any, who: typeof AFK): Response {
  if (!page) return NOT_FOUND();
  if (body.version.number !== page.version + 1) return json(409, { errors: [{ status: 409, code: "CONFLICT", title: "Version must be incremented on update." }] });
  Object.assign(page, { title: body.title, version: body.version.number, storage: body.body.value, parent: body.parentId, by: who });
  return json(200, pageView(page, true));
}

/** The pages a v2 listing asks for: by ids, or by space and exact title, never a blog post. */
function pagesListed(q: URLSearchParams) {
  const ids = q.get("id")?.split(",");
  const title = q.get("title");
  const spaceId = q.get("space-id");
  return fake.pages
    // The title filter matched loosely here, since Atlassian's reference doesn't say it matches whole.
    .filter((p) => p.type !== "blogpost" && (!ids || ids.includes(p.id)) && (!spaceId || spaceIdOf(p.space) === spaceId) && (title === null || p.title.toLowerCase().includes(title.toLowerCase())))
    .map((p) => pageView(p, q.get("body-format") === "storage"));
}

function reset() {
  fake = {
    calls: [],
    users: { [BEARER]: AFK, [basic(SAMS.email, SAMS.token)]: SAM as any, [basic("pat@elsewhere.example", "pat-token")]: PAT as any },
    levels: [{ id: "10100", name: "Restricted" }],
    required: [],
    moreTypes: [],
    issues: [],
    pages: [
      { id: "100", title: "Notes from afk", space: "PAY", parent: "", version: 3, createdBy: SAM as any, storage: "<p>Theirs</p>" },
      { id: "200", title: "Elsewhere", space: "OPS", parent: "", version: 1, createdBy: AFK, storage: "<p>Not here</p>" },
    ],
    files: [],
    classic: new Set(),
    transitions: [
      { id: "11", name: "Start", to: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
      { id: "21", name: "Done", to: STATUS.done, fields: { resolution: { allowedValues: [{ name: "Done" }, { name: "Won't Do" }, { name: "Duplicate" }] } } },
    ],
  };
  setAtlassianFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    fake.calls.push({ method: init?.method ?? "GET", url, auth: headers.authorization ?? "", lang: headers["accept-language"] ?? "", signal: !!init?.signal, body });
    // A download redirects by hand (AFK-10338): the fake follows nothing itself.
    if (init?.redirect !== undefined && init.redirect !== "manual") throw new Error("a download must follow redirects by hand");
    return handle(init?.method ?? "GET", url, headers.authorization ?? "", body);
  }) as typeof fetch);
}

/** The urls called since the `before`th call, past the cloud id's read, in order of url: calls made together start in no fixed order. */
const urlsSince = (before: number) => fake.calls.slice(before).map((c) => c.url).filter((u) => !u.endsWith("/_edge/tenant_info")).sort();

/** Each call the fake answered 410 to: a call left on a v1 path Atlassian has removed (AFK-14883). */
let gone: string[] = [];

beforeEach(() => {
  gone = [];
  reset();
});
afterEach(() => expect(gone, "calls to v1 paths Atlassian has removed").toEqual([]));
afterAll(() => setAtlassianFetchForTests(null));

describe("who a key belongs to", () => {
  it("passes afk's service account, sent as Bearer through api.atlassian.com, and checks it sees the project", async () => {
    expect(await jiraAdapter.whoAmI(ctx("jira"))).toEqual({ kind: "service", name: "afk-payments" });
    expect(fake.calls.map((c) => c.url)).toEqual([`https://${SITE}/_edge/tenant_info`, `${JIRA}/myself`, `${JIRA}/project/PAY`]);
    expect(fake.calls[1].auth).toBe(BEARER);
    // English names whatever the account's own language, since the agreement and the mapping read them.
    expect(fake.calls[1].lang).toBe("en");
    expect(fake.calls[1].signal).toBe(true);
    await expect(jiraAdapter.whoAmI(ctx("jira", `${SITE}/OPS`))).rejects.toThrow("afk-payments can't see project OPS");
    fake.calls = [];
    expect(await confluenceAdapter.whoAmI(ctx("confluence"))).toEqual({ kind: "service", name: "afk-payments" });
    expect(fake.calls.map((c) => c.url)).toEqual([`${V1}/user/current`, `${V2}/spaces?keys=PAY&limit=250`]);
    // A key in other capitals goes in capitals too, since v2 matches a key as sent.
    expect(await confluenceAdapter.whoAmI(ctx("confluence", `${SITE}/pay`))).toEqual({ kind: "service", name: "afk-payments" });
    expect(fake.calls.at(-1)!.url).toBe(`${V2}/spaces?keys=pay,PAY&limit=250`);
    await expect(confluenceAdapter.whoAmI(ctx("confluence", `${SITE}/LEGAL`))).rejects.toThrow("afk-payments can't see space LEGAL: its admin adds it to the space.");
  });

  it("refuses a token v2 turns away, naming the granular scopes afk needs, at a space and at the site alone (AFK-14883)", async () => {
    fake.classic.add(BEARER);
    const words =
      "afk-payments's token can't read Confluence's v2 API: Confluence said 401 Unauthorized; scope does not match. afk needs a token with Confluence's granular scopes: read:content-details:confluence, read:space:confluence, read:page:confluence, write:page:confluence, read:hierarchical-content:confluence, read:content.metadata:confluence, read:attachment:confluence, write:attachment:confluence, read:user:confluence.";
    await expect(confluenceAdapter.whoAmI(ctx("confluence"))).rejects.toThrow(words);
    // The connection alone, with no space to read, still makes a v2 call, so the token is refused at Connect rather than at its first publish.
    fake.calls = [];
    await expect(confluenceAdapter.whoAmI(ctx("confluence", SITE))).rejects.toThrow(words);
    expect(fake.calls.map((c) => c.url)).toEqual([`${V1}/user/current`, `${V2}/spaces?limit=1`]);
    fake.classic.clear();
    expect(await confluenceAdapter.whoAmI(ctx("confluence", SITE))).toEqual({ kind: "service", name: "afk-payments" });
  });

  it("names a person's API token as theirs, sent as Basic to the site, and refuses a customer and a pair the site won't take, in the identity check as a connection runs it", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("AFK_TIER", "");
    try {
      expect(adapterFor("jira")).toBe(jiraAdapter);
      expect(adapterFor("confluence")).toBe(confluenceAdapter);
      const row = (tool: "jira" | "confluence", credential: Record<string, string> = SAMS) => ({ kind: (tool === "jira" ? "tracker" : "wiki") as "tracker", tool, place: `${SITE}/PAY`, public: false, credential, lapsesAt: "2027-03-12" });
      const jira = await checkConnection(row("jira"));
      expect(jira.identity).toEqual({ kind: "atlassian", name: "Sam Okafor" });
      expect(jira.lapsesAt).toBe("2027-03-12T00:00:00.000Z");
      // A person's token goes as Basic to the site itself, as Atlassian takes it, and never asks api.atlassian.com.
      expect(fake.calls.map((c) => c.url)).toEqual([`https://${SITE}/rest/api/3/myself`, `https://${SITE}/rest/api/3/project/PAY`]);
      expect(fake.calls.every((c) => c.auth === basic(SAMS.email, SAMS.token))).toBe(true);
      fake.calls = [];
      expect((await checkConnection(row("confluence"))).identity).toEqual({ kind: "atlassian", name: "Sam Okafor" });
      expect(fake.calls.map((c) => c.url)).toEqual([`https://${SITE}/wiki/rest/api/user/current`, `https://${SITE}/wiki/api/v2/spaces?keys=PAY&limit=250`]);
      await expect(checkConnection({ ...row("jira"), place: `${SITE}/OPS` })).rejects.toThrow("Sam Okafor can't see project OPS");
      // A service desk's customer isn't a member of the site.
      for (const tool of ["jira", "confluence"] as const) {
        await expect(checkConnection(row(tool, { email: "pat@elsewhere.example", token: "pat-token" }))).rejects.toThrow(
          `Pat Customer is a customer of ${SITE}, not a member, so it can't read the project or space.`,
        );
      }
      // An email and token that don't belong together: Atlassian's bare 401, said with the site's name.
      await expect(checkConnection(row("jira", { email: SAMS.email, token: "not-sams" }))).rejects.toThrow(
        `${SITE} didn't accept that email and token together: Client must be authenticated to access this resource.`,
      );
      await expect(checkConnection(row("jira", { email: SAMS.email, token: " " }))).rejects.toThrow("Paste the API token.");
      await expect(checkConnection({ ...row("jira"), credential: { value: "someone-elses" } })).rejects.toThrow("Jira didn't say who this key belongs to: Asking Jira who this key belongs to failed: Jira said 401");
      const found = await checkConnection({ ...row("jira"), credential: { value: "afk-token" } });
      expect(found.identity).toEqual({ kind: "service", name: "afk-payments" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a call Atlassian never answers", () => {
  it("is bounded, so the identity check a person's Connect awaits refuses in words inside the door's cut", async () => {
    // A fetch that hangs until its signal gives up, as a stalled Atlassian would.
    const hang = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    setAtlassianFetchForTests(hang, 50);
    vi.stubEnv("VITEST", "");
    vi.stubEnv("AFK_TIER", "");
    try {
      const started = Date.now();
      const row = { kind: "tracker" as const, tool: "jira" as const, place: `${SITE}/PAY`, public: false, credential: { value: "afk-token" }, lapsesAt: null };
      await expect(checkConnection(row)).rejects.toThrow(`${SITE} didn't answer within 0.05 s, so afk stopped waiting.`);
      // A write it timed out on may have been made (AFK-2655): an unknown outcome, never a definite no.
      const timedOut = await checkConnection(row).catch((e: unknown) => e);
      expect(timedOut).toBeInstanceOf(OutcomeUnknown);
      expect(definiteRefusal(timedOut)).toBe(false);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(ATLASSIAN_BOUND_MS * 3).toBeLessThan(15_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Jira's tracker", () => {
  const t = jiraAdapter.tracker!;

  it("files with the agreement's issue type, labels, components and fields, read against the create screen", async () => {
    const filed = await t.file(ctx("jira"), { title: "POST /payments: add idempotency_key", body: "Why.\n\nThe diff is attached.", fields: { issue_type: "Bug", labels: "afk, checkout", components: "api", Team: "Payments" } });
    expect(filed).toEqual({ key: "PAY-1", url: `https://${SITE}/browse/PAY-1` });
    expect(fake.issues[0].fields).toEqual({
      project: { key: "PAY" },
      issuetype: { id: "2" },
      summary: "POST /payments: add idempotency_key",
      description: adf("Why.\n\nThe diff is attached."),
      labels: ["afk", "checkout"],
      components: [{ id: "c1" }],
      customfield_10050: { id: "o1" },
    });
    // Task where the agreement names none.
    await t.file(ctx("jira"), { title: "x", body: "y" });
    expect(fake.issues[1].fields.issuetype).toEqual({ id: "1" });
  });

  it("refuses an issue type, field or value the project doesn't offer, and a required field the draft leaves out", async () => {
    await expect(t.file(ctx("jira"), { title: "x", body: "y", fields: { issue_type: "Epic" } })).rejects.toThrow("PAY has no issue type Epic: it offers Task, 缺陷.");
    await expect(t.file(ctx("jira"), { title: "x", body: "y", fields: { Squad: "a" } })).rejects.toThrow("PAY's Task has no field Squad afk may set");
    await expect(t.file(ctx("jira"), { title: "x", body: "y", fields: { components: "mobile" } })).rejects.toThrow("Components takes api, web, not mobile");
    fake.required = [{ fieldId: "customfield_10060", name: "Customer impact" }];
    await expect(t.file(ctx("jira"), { title: "x", body: "y" })).rejects.toThrow("PAY's Task needs Customer impact, so afk didn't file it.");
    await t.file(ctx("jira"), { title: "x", body: "y", fields: { "Customer impact": "None" } });
    expect(fake.issues[0].fields.customfield_10060).toBe("None");
  });

  it("tells the drafter each issue type's security levels, and none where the project offers none (AFK-12389)", async () => {
    fake.levels = [{ id: "10100", name: "Restricted" }, { id: "10101", name: "Staff only" }];
    expect((await t.describe!(ctx("jira"))).issueTypes).toEqual([
      { name: "Task", required: [], securityLevels: ["Restricted", "Staff only"] },
      { name: "缺陷", required: [], securityLevels: ["Restricted", "Staff only"] },
    ]);
    fake.levels = [];
    expect((await t.describe!(ctx("jira"))).issueTypes.map((i) => i.securityLevels)).toEqual([[], []]);
  });

  it("files confidentially under the security level the agreement names, and refuses by type where the project offers none", async () => {
    await confidentialFiler(jiraAdapter)(ctx("jira"), { title: "A flaw", body: "Quietly", fields: { security: "security-level Restricted" } });
    expect(fake.issues[0].fields.security).toEqual({ id: "10100" });
    // The project's only level, where the agreement names none.
    await t.fileConfidentially!(ctx("jira"), { title: "A flaw", body: "Quietly" });
    expect(fake.issues[1].fields.security).toEqual({ id: "10100" });
    await expect(t.fileConfidentially!(ctx("jira"), { title: "A flaw", body: "Quietly", fields: { security: "Internal" } })).rejects.toThrow("PAY has no security level Internal: it offers Restricted.");
    await expect(t.fileConfidentially!(ctx("jira"), { title: "A flaw", body: "Quietly", fields: { security: "Internal" } })).rejects.not.toBeInstanceOf(NoConfidentialRoute);
    fake.levels = [];
    const refused = t.fileConfidentially!(ctx("jira"), { title: "A flaw", body: "Quietly" });
    await expect(refused).rejects.toBeInstanceOf(NoConfidentialRoute);
    await expect(t.fileConfidentially!(ctx("jira"), { title: "A flaw", body: "Quietly" })).rejects.toThrow("PAY offers afk no security level, so afk didn't file it");
    expect(fake.issues).toHaveLength(2);
  });

  it("comments, reads what moved since a look with its comments, and closes by transition", async () => {
    const one = await t.file(ctx("jira"), { title: "One", body: "a" });
    const since = new Date(clock).toISOString();
    const two = await t.file(ctx("jira"), { title: "Two", body: "b" });
    await t.comment(ctx("jira"), one.key, "Any news?\nThanks");
    await expect(t.comment(ctx("jira"), "OPS-1", "x")).rejects.toThrow("OPS-1 is outside PAY, so afk didn't reach it.");
    await t.close!(ctx("jira"), two.key, "wont_do");
    expect(fake.calls.at(-1)!.body).toEqual({ transition: { id: "21" }, fields: { resolution: { name: "Won't Do" } } });
    const moved = await t.changedSince(ctx("jira"), since);
    const jql = fake.calls.find((c) => c.url.endsWith("/search/jql"))!.body.jql;
    expect(jql).toMatch(/^project = "PAY" AND reporter = currentUser\(\) AND updated >= -\d+m ORDER BY updated ASC$/);
    expect(moved.map((m) => [m.key, m.state, m.raw])).toEqual([
      ["PAY-1", "open", "To Do [new]"],
      ["PAY-2", "wont_do", "Done [done], Won't Do"],
    ]);
    expect(moved[0].comments).toEqual([{ author: "afk-payments", body: "Any news?\nThanks", at: expect.any(String) }]);
    expect(moved[1].reason).toBe("Won't Do");
    await t.close!(ctx("jira"), one.key, "done");
    expect(fake.calls.at(-1)!.body).toEqual({ transition: { id: "21" }, fields: { resolution: { name: "Done" } } });
    expect((await t.changedSince(ctx("jira"), since)).find((m) => m.key === one.key)!.state).toBe("done");
  });

  it("reads every page past the old counts: 20 issue types, 5,000 comments and 50 pages of issues (AFK-8984)", async () => {
    // Past one page of the fake's 50, which gives fewer a page than the 200 asked, as Jira may.
    fake.moreTypes = Array.from({ length: 60 }, (_, i) => ({ id: String(100 + i), name: `Type ${i}` }));
    fake.required = Array.from({ length: 60 }, (_, i) => ({ fieldId: `customfield_2${i}`, name: `Field ${i}` }));
    const described = await t.describe!(ctx("jira"));
    expect(described.issueTypes).toHaveLength(62);
    expect(described.issueTypes.at(-1)!.name).toBe("Type 59");
    expect(described.issueTypes[0].required).toHaveLength(60);
    expect(described.issueTypes[0].required.at(-1)).toBe("Field 59");
    const since = new Date(clock).toISOString();
    const updated = at();
    const many = Array.from({ length: 5_001 }, (_, i) => ({ key: `PAY-${i + 1}`, fields: {}, comments: [] as Fake["issues"][number]["comments"], status: STATUS.todo, resolution: null, updated, links: [] }));
    many[5_000].comments = Array.from({ length: 5_050 }, (_, i) => ({ author: { displayName: "Sam Okafor" }, body: adf(`c${i}`), created: at() }));
    fake.issues = many;
    const moved = await t.changedSince(ctx("jira"), since);
    expect(moved).toHaveLength(5_001);
    expect(moved.at(-1)!.key).toBe("PAY-5001");
    expect(moved.at(-1)!.comments).toHaveLength(5_050);
    expect(moved.at(-1)!.comments.at(-1)!.body).toBe("c5049");
  });

  it("reads afk's issues filed under another account by key beside its own, fifty to a search, and asks again without a key Jira can't find (AFK-12404)", async () => {
    await t.file(ctx("jira"), { title: "Ours", body: "a" });
    const since = new Date(clock).toISOString();
    const updated = at();
    fake.issues[0].updated = updated;
    const theirs = Array.from({ length: 60 }, (_, i) => ({ key: `PAY-${i + 2}`, fields: {}, comments: [], status: STATUS.todo, resolution: null, updated, links: [], theirs: true }));
    // Someone else's issue, which afk never filed: never read.
    fake.issues.push(...theirs, { key: "PAY-90", fields: {}, comments: [], status: STATUS.todo, resolution: null, updated, links: [], theirs: true });
    const moved = await t.changedSince(ctx("jira"), since, [...theirs.map((i) => i.key), "PAY-99", "OPS-7"]);
    expect(moved.map((m) => m.key).sort()).toEqual(["PAY-1", ...theirs.map((i) => i.key)].sort());
    const jqls = fake.calls.filter((c) => c.url.endsWith("/search/jql")).map((c) => c.body.jql as string);
    expect(jqls[0]).toMatch(/^project = "PAY" AND reporter = currentUser\(\) AND updated >= /);
    // PAY-99 is gone, so its batch is asked again without it; OPS-7 is outside PAY and never asked.
    expect(jqls.slice(1).map((j) => (j.match(/"PAY-\d+"/g) ?? []).length)).toEqual([50, 11, 10]);
    expect(jqls.slice(1).every((j) => j.startsWith('project = "PAY" AND key in ("PAY-'))).toBe(true);
    expect(jqls.some((j) => j.includes("OPS-7"))).toBe(false);
  });

  it("reads the team's stop label on an issue afk filed under another account, named by its key (AFK-12404)", async () => {
    await t.file(ctx("jira"), { title: "Ours", body: "a" });
    fake.issues.push({ key: "PAY-2", fields: {}, comments: [], status: STATUS.todo, resolution: null, updated: at(), links: [], theirs: true, labels: ["afk-pause"] });
    expect(await t.pausedBy!(ctx("jira"), "afk-pause")).toBeNull();
    expect(await t.pausedBy!(ctx("jira"), "afk-pause", ["PAY-2"])).toBe("PAY-2");
    fake.issues[1].status = STATUS.done;
    expect(await t.pausedBy!(ctx("jira"), "afk-pause", ["PAY-2"])).toBeNull();
  });

  it("asks of the keys alone, never its own account's other issues, at a place a use pointed at before (AFK-12462)", async () => {
    await t.file(ctx("jira"), { title: "Ours", body: "a" });
    const since = new Date(clock).toISOString();
    Object.assign(fake.issues[0], { updated: at(), labels: ["afk-pause"] });
    fake.issues.push({ key: "PAY-2", fields: {}, comments: [], status: STATUS.todo, resolution: null, updated: at(), links: [], theirs: true, labels: [] });
    expect(await t.pausedBy!(ctx("jira"), "afk-pause", ["PAY-2"])).toBe("PAY-1");
    const asked = fake.calls.length;
    expect(await t.pausedBy!(ctx("jira"), "afk-pause", ["PAY-2"], true)).toBeNull();
    expect((await t.changedSince(ctx("jira"), since, ["PAY-2"], true)).map((m) => m.key)).toEqual(["PAY-2"]);
    const jqls = fake.calls.slice(asked).filter((c) => c.url.endsWith("/search/jql")).map((c) => c.body.jql as string);
    expect(jqls).toHaveLength(2);
    expect(jqls.every((j) => j.startsWith('project = "PAY" AND key in ("PAY-2")'))).toBe(true);
  });

  it("names the issue a duplicate duplicates, so the filer can re-point the need", async () => {
    await t.file(ctx("jira"), { title: "One", body: "a" });
    const since = new Date(clock).toISOString();
    Object.assign(fake.issues[0], { status: STATUS.done, resolution: { name: "Duplicate" }, updated: at(), links: [{ type: { name: "Duplicate" }, outwardIssue: { key: "PAY-12" } }] });
    const [moved] = await t.changedSince(ctx("jira"), since);
    expect(moved).toMatchObject({ state: "wont_do", reason: "Duplicate of PAY-12" });
  });

  it("refuses to close where the workflow offers no way there", async () => {
    await t.file(ctx("jira"), { title: "One", body: "a" });
    fake.transitions = [{ id: "31", name: "Finish", to: STATUS.done }];
    await expect(t.close!(ctx("jira"), "PAY-1", "wont_do")).rejects.toThrow("PAY-1 offers afk no way to close it as won't do, so afk didn't.");
    fake.transitions = [{ id: "41", name: "Won't do", to: STATUS.wont }, { id: "31", name: "Finish", to: STATUS.done }];
    await t.close!(ctx("jira"), "PAY-1", "wont_do");
    expect(fake.calls.at(-1)!.body).toEqual({ transition: { id: "41" } });
  });
});

describe("Jira's states, as a linked todo follows them", () => {
  it.each([
    ["To Do [new]", "open"],
    ["In Progress [indeterminate]", "open"],
    ["In Review [indeterminate], Won't Do", "open"],
    ["Done [done]", "done"],
    ["Done [done], Done", "done"],
    ["Closed [done], Fixed", "done"],
    ["Released [done]", "done"],
    ["Done [done], Won't Do", "wont_do"],
    ["Closed [done], Won't Fix", "wont_do"],
    ["Done [done], Duplicate", "wont_do"],
    ["Closed [done], Cannot Reproduce", "wont_do"],
    ["Declined [done]", "wont_do"],
    ["Won't do [done]", "wont_do"],
    ["Cancelled [done]", "wont_do"],
    ["Rejected [done], Declined", "wont_do"],
    ["something Jira never said", "open"],
  ])("%s is %s", (raw, state) => {
    expect(jiraStateOf(raw)).toBe(state);
    expect(jiraAdapter.tracker!.stateOf(raw)).toBe(state);
  });

  it("writes Jira's word as the mapping reads it", () => {
    expect(jiraRaw(STATUS.wont, null)).toBe("Won't Do [done]");
    expect(jiraRaw(STATUS.done, { name: "Duplicate" })).toBe("Done [done], Duplicate");
    expect(jiraRaw(undefined, undefined)).toBe("Unknown [new]");
  });
});

describe("Confluence's wiki", () => {
  const w = confluenceAdapter.wiki!;

  it("creates afk's page under a parent by title or id, updates only its own, and reads a page", async () => {
    const page = await w.putPage(ctx("confluence"), { parent: "Notes from afk", title: "Payments API as it stands", body: "First <draft> & more.\n\nSecond line" });
    expect(page).toEqual({ id: "502", url: `https://${SITE}/wiki/spaces/PAY/pages/502` });
    expect(fake.pages[2]).toMatchObject({ parent: "100", storage: "<p>First &lt;draft&gt; &amp; more.</p><p>Second line</p>" });
    await w.putPage(ctx("confluence"), { parent: "100", title: "Payments API as it stands", body: "v2", id: page.id });
    expect(fake.pages[2]).toMatchObject({ version: 2, storage: "<p>v2</p>" });
    expect(await w.readPage(ctx("confluence"), page.id)).toEqual({ title: "Payments API as it stands", body: "v2" });
    expect(await w.readPage(ctx("confluence"), "100")).toEqual({ title: "Notes from afk", body: "Theirs" });
    // Made and written on v2: the space and the parent by id, the version after the one the page stands at.
    expect(fake.calls.find((c) => c.method === "POST")).toMatchObject({ url: `${V2}/pages`, body: { spaceId: "10", status: "current", title: "Payments API as it stands", parentId: "100", body: { representation: "storage" } } });
    expect(fake.calls.find((c) => c.method === "PUT")).toMatchObject({ url: `${V2}/pages/502`, body: { id: "502", status: "current", parentId: "100", version: { number: 2 }, body: { representation: "storage", value: "<p>v2</p>" } } });
  });

  it("refuses a page another account made, one outside the space, and a parent that isn't there", async () => {
    await expect(w.putPage(ctx("confluence"), { parent: "Notes from afk", title: "Theirs", body: "x", id: "100" })).rejects.toThrow("Page 100 is not one afk made, so afk didn't change it.");
    await expect(w.putPage(ctx("confluence"), { parent: "Notes from afk", title: "x", body: "x", id: "200" })).rejects.toThrow("Page 200 is outside space PAY");
    await expect(w.readPage(ctx("confluence"), "200")).rejects.toThrow("Page 200 is outside space PAY");
    await expect(w.putPage(ctx("confluence"), { parent: "Nowhere", title: "x", body: "x" })).rejects.toThrow("There is no page titled Nowhere in PAY");
    expect(fake.pages.map((p) => p.version)).toEqual([3, 1]);
  });
});

describe("through a person's API token (AFK-9813)", () => {
  const sam = (tool: "jira" | "confluence") => ctx(tool, `${SITE}/PAY`, SAMS);

  it("files, files confidentially and comments in Jira as the person, as Basic to the site", async () => {
    const t = jiraAdapter.tracker!;
    const filed = await t.file(sam("jira"), { title: "POST /payments: add idempotency_key", body: "Why.", fields: { issue_type: "Bug", labels: "afk" } });
    expect(filed).toEqual({ key: "PAY-1", url: `https://${SITE}/browse/PAY-1` });
    expect(fake.issues[0].fields).toMatchObject({ project: { key: "PAY" }, issuetype: { id: "2" }, labels: ["afk"] });
    await t.fileConfidentially!(sam("jira"), { title: "A flaw", body: "Quietly" });
    expect(fake.issues[1].fields.security).toEqual({ id: "10100" });
    await t.comment(sam("jira"), filed.key, "Still wanted.");
    expect(fake.issues[0].comments.map((c) => c.author.displayName)).toEqual(["Sam Okafor"]);
    expect(fake.calls.filter((c) => c.url !== `https://${SITE}/_edge/tenant_info`).every((c) => c.url.startsWith(`https://${SITE}/rest/api/3/`) && c.auth === basic(SAMS.email, SAMS.token))).toBe(true);
  });

  it("writes and reads Confluence pages as the person, updating only a page their account made", async () => {
    const w = confluenceAdapter.wiki!;
    const page = await w.putPage(sam("confluence"), { parent: "Notes from afk", title: "Payments API as it stands", body: "First" });
    expect(page).toEqual({ id: "502", url: `https://${SITE}/wiki/spaces/PAY/pages/502` });
    expect(fake.pages[2]).toMatchObject({ parent: "100", createdBy: SAM });
    await w.putPage(sam("confluence"), { parent: "100", title: "Payments API as it stands", body: "v2", id: page.id });
    expect(await w.readPage(sam("confluence"), page.id)).toEqual({ title: "Payments API as it stands", body: "v2" });
    // The account afk made a page as is the one Confluence checks: a page afk's service account made is not the person's.
    fake.pages.push({ id: "300", title: "afk's", space: "PAY", parent: "100", version: 1, createdBy: AFK, storage: "<p>x</p>" });
    await expect(w.putPage(sam("confluence"), { parent: "100", title: "afk's", body: "y", id: "300" })).rejects.toThrow("Page 300 is not one afk made, so afk didn't change it.");
    expect(fake.calls.every((c) => c.url.startsWith(`https://${SITE}/wiki/api/v2/`) || c.url === `https://${SITE}/wiki/rest/api/user/current`)).toBe(true);
    expect(fake.calls.every((c) => c.auth === basic(SAMS.email, SAMS.token))).toBe(true);
  });
});

describe("Confluence read for every session of its client (AFK-9816)", () => {
  const r = confluenceAdapter.wikiRead!;
  const site = ctx("confluence", SITE);

  it("searches with CQL held to the spaces named, on v1, and gives each page's excerpt as text", async () => {
    fake.pages.push({ id: "101", title: "Refunds", space: "PAY", parent: "100", version: 1, createdBy: SAM as any, storage: "<p>Refunds settle in <b>two</b> days</p>" });
    fake.pages.push({ id: "300", title: "Refunds HR", space: "HR", parent: "", version: 1, createdBy: SAM as any, storage: "<p>Refunds</p>" });
    const hits = await r.search(site, ["PAY", "OPS"], 'refunds "now"', 10);
    const call = fake.calls.find((c) => c.url.includes("/search?"))!;
    expect(call.url.startsWith(`${V1}/search?`)).toBe(true);
    expect(new URL(call.url).searchParams.get("cql")).toBe('space in ("PAY", "OPS") AND type = page AND text ~ "refunds \\"now\\""');
    expect(hits).toEqual([]);
    const found = await r.search(site, ["PAY", "OPS"], "refunds", 10);
    expect(found).toEqual([{ id: "101", title: "Refunds", space: "PAY", excerpt: "Refunds & Refunds settle in two days", url: `https://${SITE}/wiki/spaces/PAY/pages/101`, type: "page" }]);
    // A space whose key couldn't stand quoted is never sent.
    expect(await r.search(site, ['P"AY'], "refunds", 10)).toEqual([]);
  });

  it("reads a page as text with the pages under it, by id or by title, and answers one in another space as outside", async () => {
    // A title that only holds the one asked for comes first, and is passed over: the title is matched whole.
    fake.pages.unshift({ id: "98", title: "Refunds archive", space: "PAY", parent: "", version: 1, createdBy: SAM as any, storage: "<p>Old</p>" });
    fake.pages.push({ id: "101", title: "Refunds", space: "PAY", parent: "100", version: 1, createdBy: SAM as any, storage: "<p>Under it</p>" });
    // A folder under a page is no page to read, so it isn't listed as one.
    fake.pages.push({ id: "103", title: "Old notes", space: "PAY", parent: "100", version: 1, createdBy: SAM as any, storage: "", type: "folder" });
    expect(await r.page(site, { id: "100" }, ["PAY"])).toEqual({
      id: "100",
      title: "Notes from afk",
      space: "PAY",
      text: "Theirs",
      url: `https://${SITE}/wiki/spaces/PAY/pages/100`,
      version: 3,
      ancestors: [],
      labels: [],
      children: [{ id: "101", title: "Refunds" }],
      moreChildren: false,
      attachments: [],
      moreAttachments: false,
    });
    expect((await r.page(site, { space: "PAY", title: "Refunds" }, ["PAY"]))).toMatchObject({ id: "101", text: "Under it", children: [] });
    const before = fake.calls.length;
    expect(await r.page(site, { id: "200" }, ["PAY"])).toEqual({ outside: "OPS", title: "Elsewhere" });
    // Neither the text of a page outside the spaces nor the pages under it is read: the page with no body, the spaces held, and the other space's key.
    expect(urlsSince(before)).toEqual([`${V2}/pages/200`, `${V2}/spaces/20`, `${V2}/spaces?keys=PAY&limit=250`]);
    const then = fake.calls.length;
    expect(await r.page(site, { space: "OPS", title: "Elsewhere" }, ["PAY"])).toEqual({ outside: "OPS", title: "Elsewhere" });
    expect(urlsSince(then)).toEqual([`${V2}/pages?space-id=20&title=Elsewhere&status=current&limit=250`, `${V2}/spaces?keys=PAY,OPS&limit=250`]);
    // A space held in other capitals is the same space.
    expect(await r.page(site, { id: "100" }, ["pay"])).toMatchObject({ id: "100", space: "PAY" });
    expect(await r.page(site, { id: "999" }, ["PAY"])).toBeNull();
    await expect(r.page(site, { id: "1 OR 1=1" }, ["PAY"])).rejects.toThrow("is not a Confluence page's id");
  });
  it("gives a page its version, when it changed, the pages above it and the labels its readers see, and each hit when it changed (AFK-10335)", async () => {
    fake.pages.push({ id: "101", title: "Releases", space: "PAY", parent: "100", version: 4, createdBy: SAM as any, storage: "<p>Above</p>" });
    fake.pages.push({
      id: "102",
      title: "Release runbook",
      space: "PAY",
      parent: "101",
      version: 12,
      createdBy: SAM as any,
      storage: "<p>Run the release</p>",
      when: "2026-03-14T09:30:00.000+01:00",
      labels: [{ name: "runbook", prefix: "global" }, { name: "mine", prefix: "my" }, { name: "ops", prefix: "team" }],
    });
    const before = fake.calls.length;
    expect(await r.page(site, { id: "102" }, ["PAY"])).toMatchObject({ version: 12, changedAt: "2026-03-14T08:30:00.000Z", ancestors: ["Notes from afk", "Releases"], labels: ["runbook", "ops"] });
    // On v2 (AFK-14883): the page and the spaces, then its body, labels, the pages under and above it and its files, and the titles above it in one read.
    expect(urlsSince(before)).toEqual([
      `${V2}/pages/102`,
      `${V2}/pages/102/ancestors?limit=250`,
      `${V2}/pages/102/attachments?limit=100`,
      `${V2}/pages/102/direct-children?limit=100`,
      `${V2}/pages/102/labels?limit=250`,
      `${V2}/pages/102?body-format=storage`,
      `${V2}/pages?id=100,101&limit=250`,
      `${V2}/spaces?keys=PAY&limit=250`,
    ]);
    expect(await r.search(site, ["PAY"], "runbook", 10)).toEqual([expect.objectContaining({ id: "102", changedAt: "2026-03-14T08:30:00.000Z" })]);
    expect(new URL(fake.calls.at(-1)!.url).searchParams.get("expand")).toBe("content.space,content.version");
    // A page whose version says no time has none, rather than a guess.
    expect(await r.page(site, { id: "101" }, ["PAY"])).not.toHaveProperty("changedAt");
  });

  it("follows v2's cursor for a page's labels, and says there are more pages under it where v2 gives a next (AFK-14883)", async () => {
    fake.pages[0].labels = Array.from({ length: 260 }, (_, i) => ({ name: `l${i}`, prefix: "global" }));
    for (let i = 0; i < 101; i++) fake.pages.push({ id: String(1000 + i), title: `Child ${i}`, space: "PAY", parent: "100", version: 1, createdBy: SAM as any, storage: "" });
    const before = fake.calls.length;
    const page = (await r.page(site, { id: "100" }, ["PAY"])) as WikiPage;
    expect({ labels: page.labels.length, children: page.children.length, moreChildren: page.moreChildren }).toEqual({ labels: 260, children: 100, moreChildren: true });
    expect(fake.calls.slice(before).map((c) => c.url).filter((u) => u.includes("/labels"))).toEqual([`${V2}/pages/100/labels?limit=250`, `${V2}/pages/100/labels?limit=250&cursor=250`]);
    // A title's listing is followed past its first page until the whole title turns up.
    for (let i = 0; i < 251; i++) fake.pages.push({ id: String(2000 + i), title: `Old runbook ${i}`, space: "PAY", parent: "", version: 1, createdBy: SAM as any, storage: "" });
    fake.pages.push({ id: "2999", title: "Runbook", space: "PAY", parent: "", version: 1, createdBy: SAM as any, storage: "<p>Found</p>" });
    expect(await r.page(site, { space: "PAY", title: "Runbook" }, ["PAY"])).toMatchObject({ id: "2999", text: "Found" });
    expect(fake.calls.filter((c) => c.url.includes("title=Runbook&")).map((c) => new URL(c.url).searchParams.get("cursor"))).toEqual([null, "250"]);
    // A part Confluence fails to send fails the read in its words, rather than a page read short.
    fake.broken = "/pages/100?body-format=storage";
    await expect(r.page(site, { id: "100" }, ["PAY"])).rejects.toThrow("Reading page 100 failed: Confluence said 500 Something went wrong");
  });

  it("reads a page's storage as markdown, a link by title alone pointing into the page's own space (AFK-10318)", async () => {
    fake.pages.push({ id: "102", title: "Runbook", space: "PAY", parent: "100", version: 1, createdBy: SAM as any, storage: '<h2>Release</h2><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[make release]]></ac:plain-text-body></ac:structured-macro><p>Else <ac:link><ri:page ri:content-title="Rollback" /></ac:link>.</p>' });
    expect(await r.page(site, { id: "102" }, ["PAY"])).toMatchObject({ text: "## Release\n\n```bash\nmake release\n```\n\nElse [Rollback](<confluence:PAY/Rollback>)." });
  });
});

describe("a page named by its url (AFK-10334)", () => {
  const r = confluenceAdapter.wikiRead!;
  const which = (url: string) => {
    const address = wikiAddress(url);
    if ("refused" in address) throw new Error(address.refused);
    return address.which;
  };

  it("looks each form up as an id or a title is, and never requests a short link, as Bearer through api.atlassian.com or Basic to the site", async () => {
    fake.pages.push({ id: "1355412691", title: "Release runbook", space: "PAY", parent: "", version: 1, createdBy: SAM as any, storage: "<p>Ship it</p>" });
    const forms: [string, string][] = [
      [`https://${SITE}/wiki/spaces/PAY/pages/1355412691/Release+runbook`, "/api/v2/pages/1355412691"],
      [`https://${SITE}/wiki/pages/viewpage.action?pageId=1355412691`, "/api/v2/pages/1355412691"],
      [`https://${SITE}/wiki/x/0-TJU`, "/api/v2/pages/1355412691"],
      [`https://${SITE}/wiki/display/PAY/Release+runbook`, "/api/v2/spaces?keys=PAY&limit=250"],
      ["confluence:PAY/Release runbook", "/api/v2/spaces?keys=PAY&limit=250"],
      ["confluence:1355412691", "/api/v2/pages/1355412691"],
    ];
    for (const [form, first] of forms) {
      for (const [credential, base, auth] of [
        [{ value: "afk-token" }, WIKI, BEARER],
        [SAMS, `https://${SITE}/wiki`, basic(SAMS.email, SAMS.token)],
      ] as const) {
        const before = fake.calls.length;
        expect(await r.page(ctx("confluence", SITE, credential), which(form), ["PAY"]), form).toMatchObject({ id: "1355412691", title: "Release runbook", text: "Ship it" });
        const calls = fake.calls.slice(before).filter((c) => !c.url.endsWith("/_edge/tenant_info"));
        expect(calls[0].url, form).toBe(`${base}${first}`);
        expect(calls.every((c) => c.url.startsWith(`${base}/`) && c.auth === auth && !c.url.includes("/x/")), form).toBe(true);
      }
    }
  });

  it("reads only the space of a page a url names outside the spaces", async () => {
    const before = fake.calls.length;
    expect(await r.page(ctx("confluence", SITE), which(`https://${SITE}/wiki/x/yA`), ["PAY"])).toEqual({ outside: "OPS", title: "Elsewhere" });
    expect(urlsSince(before)).toEqual([`${V2}/pages/200`, `${V2}/spaces/20`, `${V2}/spaces?keys=PAY&limit=250`]);
  });
});

describe("search_wiki's filters on Confluence (AFK-10336)", () => {
  const r = confluenceAdapter.wikiRead!;
  const site = ctx("confluence", SITE);
  const cqlOf = () => new URL(fake.calls.filter((c) => c.url.includes("/search?")).at(-1)!.url).searchParams.get("cql");
  const add = () => {
    fake.pages.push({ id: "101", title: "ADR 1", space: "PAY", parent: "100", version: 1, createdBy: SAM as any, storage: "<p>Refunds by card</p>", labels: [{ name: "adr", prefix: "global" }, { name: "decision", prefix: "global" }], when: "2026-03-14T10:00:00.000Z" });
    fake.pages.push({ id: "102", title: "ADR 2", space: "PAY", parent: "101", version: 1, createdBy: SAM as any, storage: "<p>Refunds by bank</p>", labels: [{ name: "adr", prefix: "global" }], when: "2026-03-20T10:00:00.000Z" });
    fake.pages.push({ id: "103", title: "Q1 review", space: "PAY", parent: "", version: 1, createdBy: SAM as any, storage: "<p>Refunds rose</p>", type: "blogpost", labels: [{ name: "adr", prefix: "global" }], when: "2026-04-01T10:00:00.000Z" });
  };

  it("writes each filter as a clause after the spaces, which stay the first conjunct", async () => {
    add();
    const hits = await r.search(site, ["PAY"], null, 10, { labels: ["adr"], since: "2026-03-01", newestFirst: true });
    expect(cqlOf()).toBe('space in ("PAY") AND type = page AND label = "adr" AND lastmodified >= "2026-03-01" ORDER BY lastmodified DESC');
    expect(hits.map((h) => h.id)).toEqual(["102", "101"]);
    await r.search(site, ["PAY", "OPS"], "refunds", 5, { labels: ["adr", "team:payments"], title: 'Say "hi" (twice) OR \\ not', since: "2026-03-01", under: "100", blogPosts: true, newestFirst: true });
    expect(cqlOf()).toBe('space in ("PAY", "OPS") AND type in (page, blogpost) AND text ~ "refunds" AND label = "adr" AND label = "team:payments" AND title = "Say \\"hi\\" (twice) OR \\\\ not" AND lastmodified >= "2026-03-01" AND ancestor = 100 ORDER BY lastmodified DESC');
    // A query given alone keeps today's clauses, the spaces first.
    await r.search(site, ["PAY"], "refunds", 10);
    expect(cqlOf()).toBe('space in ("PAY") AND type = page AND text ~ "refunds"');
  });

  it("finds an exact title, the pages beneath a page at any depth, and blog posts only where asked, each naming its type", async () => {
    add();
    expect((await r.search(site, ["PAY"], null, 10, { title: "ADR 2" })).map((h) => h.id)).toEqual(["102"]);
    expect((await r.search(site, ["PAY"], null, 10, { under: "100" })).map((h) => h.id)).toEqual(["101", "102"]);
    expect((await r.search(site, ["PAY"], "rose", 10)).map((h) => h.id)).toEqual([]);
    expect(await r.search(site, ["PAY"], "rose", 10, { blogPosts: true })).toEqual([
      { id: "103", title: "Q1 review", space: "PAY", excerpt: "Q1 review & Refunds rose", url: `https://${SITE}/wiki/spaces/PAY/pages/103`, changedAt: "2026-04-01T10:00:00.000Z", type: "blog post" },
    ]);
    // read_wiki_page reads a blog post by its id.
    expect(await r.page(site, { id: "103" }, ["PAY"])).toMatchObject({ id: "103", title: "Q1 review", text: "Refunds rose" });
  });

  it("refuses a value that fails its pattern before any call: a quote, a parenthesis or an OR in each", async () => {
    const before = fake.calls.length;
    for (const label of ['adr"', "adr)", "adr OR x", "my:own", ""]) await expect(r.search(site, ["PAY"], null, 10, { labels: [label] })).rejects.toThrow(`${label} is not a Confluence label.`);
    for (const since of ['2026-03-01" OR "1', "2026-03-01)", "2026-02-30", "1 Mar 2026"]) await expect(r.search(site, ["PAY"], null, 10, { since })).rejects.toThrow(`${since} is not a day written YYYY-MM-DD.`);
    for (const under of ["1 OR 1=1", '1"', "(1)"]) await expect(r.search(site, ["PAY"], null, 10, { under })).rejects.toThrow(`${under} is not a Confluence page's id.`);
    await expect(r.pageSpace(site, "1 OR 1=1")).rejects.toThrow("is not a Confluence page's id");
    expect(fake.calls.length).toBe(before);
  });

  it("reads a page's title and space alone, with nothing of its text, for a search under it", async () => {
    expect(await r.pageSpace(site, "100")).toEqual({ id: "100", title: "Notes from afk", space: "PAY" });
    // The page with no body, then its space's key by the id v2 gives.
    expect(urlsSince(fake.calls.length - 2)).toEqual([`${V2}/pages/100`, `${V2}/spaces/10`]);
    expect(await r.pageSpace(site, "999")).toBeNull();
  });
});

describe("a page's attachments, read for every session of its client (AFK-10338)", () => {
  const r = confluenceAdapter.wikiRead!;
  const site = ctx("confluence", SITE);
  const person = ctx("confluence", SITE, SAMS);
  const MB = 2 ** 20;
  const drawio = (over: Partial<Fake["files"][number]> = {}) => ({ id: "att7", page: "100", title: "design.drawio", mediaType: "application/vnd.jgraph.mxfile", size: 5, bytes: Buffer.from("<mx/>"), ...over });

  it("lists a page's files, up to 100, saying where there are more", async () => {
    fake.files.push(drawio(), ...Array.from({ length: 100 }, (_, i) => ({ ...drawio(), id: `att${100 + i}`, title: `f${i}.txt`, mediaType: "text/plain" })));
    const page = (await r.page(site, { id: "100" }, ["PAY"])) as Awaited<ReturnType<typeof r.page>> & { attachments: unknown[]; moreAttachments: boolean };
    expect(page.attachments).toHaveLength(100);
    expect(page.attachments[0]).toEqual({ id: "att7", name: "design.drawio", mediaType: "application/vnd.jgraph.mxfile", size: 5 });
    expect(page.moreAttachments).toBe(true);
    expect(fake.calls.some((c) => c.url === `${V2}/pages/100/attachments?limit=100`)).toBe(true);
  });

  it("reads a file's metadata and its page's space by id, or by page and name, and answers one in another space as outside, its bytes unread", async () => {
    fake.files.push(drawio(), drawio({ id: "att8", page: "200", title: "elsewhere.txt" }));
    const file = { id: "att7", name: "design.drawio", mediaType: "application/vnd.jgraph.mxfile", size: 5, page: { id: "100", title: "Notes from afk" }, space: "PAY" };
    expect(await r.attachment(site, { id: "att7" }, ["PAY"])).toEqual(file);
    expect(await r.attachment(site, { page: "100", name: "design.drawio" }, ["pay"])).toEqual(file);
    const before = fake.calls.length;
    expect(await r.attachment(site, { id: "att8" }, ["PAY"])).toEqual({ outside: "OPS", page: "Elsewhere", name: "elsewhere.txt" });
    expect(await r.attachment(site, { page: "200", name: "elsewhere.txt" }, ["PAY"])).toEqual({ outside: "OPS", page: "Elsewhere", name: "elsewhere.txt" });
    // Only the file's metadata and its page's space: no listing, no download.
    expect(urlsSince(before)).toEqual([`${V2}/attachments/att8`, `${V2}/pages/200`, `${V2}/pages/200`, `${V2}/spaces/20`, `${V2}/spaces/20`, `${V2}/spaces?keys=PAY&limit=250`, `${V2}/spaces?keys=PAY&limit=250`]);
    expect(await r.attachment(site, { id: "att99" }, ["PAY"])).toBeNull();
    expect(await r.attachment(site, { page: "100", name: "gone.txt" }, ["PAY"])).toBeNull();
    await expect(r.attachment(site, { id: "../att7" }, ["PAY"])).rejects.toThrow("is not a Confluence attachment's id");
    await expect(r.attachment(site, { page: "1 OR 1=1", name: "x" }, ["PAY"])).rejects.toThrow("is not a Confluence page's id");
  });

  it("downloads as Bearer through api.atlassian.com and as Basic on the site, following a redirect to Atlassian's media host with the key stripped", async () => {
    fake.files.push(drawio({ redirect: `${MEDIA}/file/att7/binary?token=media-token` }));
    const file = (await r.attachment(site, { id: "att7" }, ["PAY"])) as Exclude<Awaited<ReturnType<typeof r.attachment>>, null | { outside: string }>;
    fake.calls = [];
    expect(Buffer.from(await r.download(site, file, 50 * MB)).toString()).toBe("<mx/>");
    expect(fake.calls.map((c) => [c.url, c.auth])).toEqual([
      [`${V1}/content/100/child/attachment/att7/download`, BEARER],
      [`${MEDIA}/file/att7/binary?token=media-token`, ""],
    ]);
    fake.calls = [];
    expect(Buffer.from(await r.download(person, file, 50 * MB)).toString()).toBe("<mx/>");
    expect(fake.calls.map((c) => [c.url, c.auth])).toEqual([
      [`https://${SITE}/wiki/rest/api/content/100/child/attachment/att7/download`, basic(SAMS.email, SAMS.token)],
      [`${MEDIA}/file/att7/binary?token=media-token`, ""],
    ]);
  });

  it("follows a redirect on the same host with the key, and never gives it back once a hop has left that host", async () => {
    fake.files.push(drawio({ redirect: `https://${SITE}/wiki/rest/api/content/100/child/attachment/att8/download` }), drawio({ id: "att8", redirect: `${MEDIA}/file/att7/binary?token=media-token` }));
    const file = { id: "att7", name: "design.drawio", mediaType: "", size: 5, page: { id: "100", title: "Notes from afk" }, space: "PAY" };
    expect(Buffer.from(await r.download(person, file, 50 * MB)).toString()).toBe("<mx/>");
    expect(fake.calls.map((c) => c.auth)).toEqual([basic(SAMS.email, SAMS.token), basic(SAMS.email, SAMS.token), ""]);
  });

  it("refuses a redirect to a host that isn't Atlassian's, to plain http, and past five hops", async () => {
    const file = { id: "att7", name: "design.drawio", mediaType: "", size: 5, page: { id: "100", title: "Notes from afk" }, space: "PAY" };
    for (const [to, host] of [
      ["https://evil.example/steal", "evil.example"],
      ["https://atlassian.net.evil.example/x", "atlassian.net.evil.example"],
      ["http://api.media.atlassian.com/file/att7/binary?token=media-token", "api.media.atlassian.com"],
    ]) {
      fake.files = [drawio({ redirect: to })];
      fake.calls = [];
      await expect(r.download(site, file, 50 * MB)).rejects.toThrow(`Confluence sent afk to ${host} for design.drawio, which isn't Atlassian's, so afk didn't follow.`);
      expect(fake.calls.map((c) => c.url).filter((u) => !u.endsWith("/_edge/tenant_info"))).toEqual([`${V1}/content/100/child/attachment/att7/download`]);
    }
    fake.files = [drawio({ redirect: `${V1}/content/100/child/attachment/att7/download` })];
    await expect(r.download(site, file, 50 * MB)).rejects.toThrow("Confluence redirected design.drawio more than 5 times, so afk stopped following it.");
  });

  it("refuses a body past the most it reads, holding no more of it", async () => {
    fake.files.push(drawio({ bytes: Buffer.alloc(2048) }));
    const file = { id: "att7", name: "design.drawio", mediaType: "", size: 5, page: { id: "100", title: "Notes from afk" }, space: "PAY" };
    await expect(r.download(site, file, 1024)).rejects.toThrow("design.drawio is 0.1 MB, more than the 50 MB afk reads.");
    // The same where the response states its length up front.
    setAtlassianFetchForTests((async () => new Response(new Uint8Array(4096), { status: 200, headers: { "content-length": String(60 * MB) } })) as typeof fetch);
    await expect(r.download(person, file, 50 * MB)).rejects.toThrow("design.drawio is 60 MB, more than the 50 MB afk reads.");
  });

  it("is bounded as a whole, redirects and body together, by a bound of its own longer than a call's", async () => {
    expect(ATLASSIAN_DOWNLOAD_MS).toBe(30_000);
    expect(ATLASSIAN_DOWNLOAD_MS).toBeGreaterThan(ATLASSIAN_BOUND_MS);
    const file = { id: "att7", name: "design.drawio", mediaType: "", size: 5, page: { id: "100", title: "Notes from afk" }, space: "PAY" };
    // A body that starts and never ends.
    const hang = (async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(8));
            init.signal?.addEventListener("abort", () => c.error(init.signal!.reason));
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    setAtlassianFetchForTests(hang, 50);
    await expect(r.download(person, file, 50 * MB)).rejects.toThrow(`${SITE} didn't send design.drawio within 0.05 s, so afk stopped waiting.`);
  });
});

describe("the formats", () => {
  it("round-trips text through Atlassian Document Format and Confluence's storage format", () => {
    const text = "One line\nand the next\n\nA new paragraph";
    expect(adfText(adf(text))).toBe(text);
    expect(storageMarkdown(storageOf(text))).toBe(text);
    expect(adfText({ type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { text: "@afk" } }, { type: "text", text: " thanks" }] }] })).toBe("@afk thanks");
  });
});
