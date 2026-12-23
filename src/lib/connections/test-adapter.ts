import type {
  ConnectionAdapter,
  ConnectionContext,
  ConnectionTool,
  IssueChange,
  IssueState,
  WhoAmI,
} from "./types";
import { ConnectionRefused, TOOLS } from "./types";
import type { HandPage } from "../domain/artefact-publishes";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { sizeWords } from "../wiki-attachments/limits";
import { customerRefusal, siteAlone } from "./atlassian";
import { storageMarkdown, storagePlain } from "./confluence-storage";
import { PAGE_ID, checkPlace, searchCql } from "./confluence";

/**
 * The test adapter (AFK-2649): a stand-in that plays any tool, in the suite
 * and on the integration tier, as a `stub://` delivery target does
 * (`standInsAllowed`). It reaches nothing outside afk.
 *
 * Its credential is text of `key: value` lines, which say what the tool
 * would answer:
 * - `service: afk-payments` or `app: afk-reader` — a service account or an
 *   app installation, which afk may act as. Text with neither is a service
 *   account named `afk-test`, or, where an `email` field comes beside the
 *   token, a person named by that email;
 * - `atlassian: Sam Okafor` — a person's API token, named as theirs
 *   (AFK-9813);
 * - `customer: Sam Okafor` — a service desk's customer, which Jira and
 *   Confluence refuse by name;
 * - `lapses: 2027-02-03` — when the tool says the key lapses;
 * - `public: yes` — the tracker is public;
 * - `refuse: <why>` — the tool refuses the key, as one revoked would be;
 * - `types: Task: components, priority; Bug` and `labels: afk, api` — a
 *   tracker's issue types, each with the fields it requires, and its labels,
 *   as `describe` reads them (AFK-2654).
 *
 * - `page: PAY | 101 | Runbook | 100 | text` — one line per page the wiki
 *   holds for its client's sessions to read (AFK-9816): its space, id,
 *   title, the id of the page it sits under (or `-`), and its text, where
 *   `\n` stands for a line break. Text holding a tag is storage format, read
 *   through the converter Confluence's own pages go through (AFK-10318), so a
 *   copy shows what it makes; plain text is read as it is. The titles of the
 *   pages its parents name, the root first, are its ancestors (AFK-10335);
 * - `page-version: 101 | 12 | 2026-03-14T09:30:00Z` — a page's version and
 *   when it changed, by its id (AFK-10335). A page with none is at version 1,
 *   with no time, which sorts oldest in a search and fails any `since`;
 * - `page-labels: 101 | adr, decision` — a page's labels, by its id, which a
 *   search's `label` matches, a `my:` one never;
 * - `blog: OPS | 401 | Q1 review | - | text` — a blog post, written as a
 *   page is, which a search finds only where it asks for blog posts
 *   (AFK-10336);
 * - `attachment: 101 | att7 | design.drawio | application/vnd.jgraph.mxfile | - | design.drawio`
 *   — one line per file attached to a page (AFK-10338): the page's id, the
 *   file's id, name and media type, the size the wiki states for it (`-`
 *   for the fixture's own), and the committed fixture its bytes come from,
 *   by its name in `wiki-fixtures/` (`-` for none, as for a file stated too
 *   big to read). A copy ships that directory (`next.config.ts`).
 *
 * A page found by any address `read_wiki_page` takes by `url` (AFK-10334)
 * is found by the id or the space and title it names, so a short link to a
 * page reads it where its `page:` line's id is the number the link encodes;
 * a read hands back the page's address in Confluence's own form.
 *
 * Its tracker and wiki keep what afk files in memory, per place, so a test
 * can file, comment and read back, and play the team's own acts on an issue
 * (`playTeam`, AFK-2656): a state, a reply, a label, a move or a deletion.
 *
 * Its publishing (AFK-14487) keeps the pages afk makes in memory, per site,
 * each with its version, who made that version and when, and its files: a
 * space is one a `page:` line names, and a parent a `page:` line's page or
 * one afk made. `attaching: <words>` has it refuse each file in those words,
 * as a space without the permission does. `playWikiEdit` plays a person's
 * edit of such a page in Confluence, which moves its version on under their
 * name; their editor names each file the body named before it was on the
 * page `UNKNOWN_ATTACHMENT`, as Confluence's does (AFK-14755).
 * `playHandPage` plays a page someone made by hand, which an artefact may
 * take over (AFK-14937); a `page:` line's page reads as one too, with
 * `page-version:` and `page-by:` lines giving its version and its people.
 * Its `slowMs` has a read of it as a page made by hand answer only after
 * that long, as a Confluence slow to answer does.
 */

interface Played {
  issues: {
    key: string;
    title: string;
    body: string;
    confidential: boolean;
    state: string;
    updatedAt: string;
    comments: IssueChange["comments"];
    labels: string[];
    /** Who filed it: the credential's own name, as a tracker's reporter. */
    reporter: string;
    /** Deleted, or moved: within the place under a new key, or away out of it. */
    gone?: "deleted" | "away";
    was?: string;
  }[];
  pages: { id: string; parent: string; title: string; body: string }[];
}

/** A page afk published through the stand-in (AFK-14487), as Confluence would keep it. */
interface PlayedPage {
  id: string;
  space: string;
  parent: string;
  title: string;
  body: string;
  version: number;
  by: string;
  at: string;
  files: Map<string, number>;
  /**
   * Each file a body named before it was on the page, which Confluence's
   * editor can't find: kept for good, the stricter reading, since staging
   * hasn't shown whether a later body naming it clears it (AFK-14755).
   */
  unfound: Set<string>;
  /** Who made it, where someone made it by hand (AFK-14937); afk's own pages are made by the credential's account. */
  createdBy?: string;
  /** How long each read of it waits before it answers. */
  slowMs?: number;
}

/** The files a storage body names, as its images' `ri:filename`s. */
const filesNamed = (body: string) => [...body.matchAll(/ri:filename="([^"]*)"/g)].map((m) => m[1]);

const g = globalThis as unknown as {
  __afkTestConnections?: Map<string, Played>;
  __afkTestRepos?: Map<string, { dir: string; bytes?: number }>;
  __afkTestPublished?: Map<string, PlayedPage[]>;
};
const played = (g.__afkTestConnections ??= new Map());
// The pages afk published, by `<tool> <site>`, so a page's id is the site's own whatever its space (AFK-14487).
const published = (g.__afkTestPublished ??= new Map<string, PlayedPage[]>());
// The repos a test plays a code host's with (AFK-2651): a local repo the mirror fetches, by `<tool> <owner/repo>`.
const repos = (g.__afkTestRepos ??= new Map());

/**
 * For tests: play `repo` on `tool` with the local repo at `dir`, so the
 * mirror fetches it, and say its size where `bytes` is given. Only a test
 * points the stand-in at a directory: a connection's own words never do.
 */
export function playRepo(tool: ConnectionTool, repo: string, dir: string, bytes?: number): void {
  repos.set(`${tool} ${repo}`, { dir, bytes });
}

function placeOf(ctx: ConnectionContext): Played {
  const key = `${ctx.tool} ${ctx.place}`;
  let p = played.get(key);
  if (!p) played.set(key, (p = { issues: [], pages: [] }));
  return p;
}

/** For tests: what the stand-in holds at a place, or forget everything. */
export function playedAt(tool: ConnectionTool, place: string): Played | undefined {
  return played.get(`${tool} ${place}`);
}

export function resetTestConnections(): void {
  played.clear();
  repos.clear();
  published.clear();
}

/** The pages afk published at a site through the stand-in, made on first use (AFK-14487). */
function publishedAt(tool: ConnectionTool, site: string): PlayedPage[] {
  const key = `${tool} ${site}`;
  let list = published.get(key);
  if (!list) published.set(key, (list = []));
  return list;
}

/** For tests: the page afk published at a site through the stand-in, by its id (AFK-14487). */
export function publishedPage(tool: ConnectionTool, site: string, id: string): Readonly<PlayedPage> | undefined {
  return published.get(`${tool} ${site}`)?.find((p) => p.id === id);
}

/**
 * For tests: a person's edit of a page afk published (AFK-14487), made in
 * Confluence's own editor, so the page moves to its next version under
 * their name, stamped `at`. `body` is the page's storage as their edit
 * leaves it, or `(before) => after` of the storage it stood at (AFK-14492);
 * left out, the edit changes nothing afk reads but the version.
 */
export function playWikiEdit(tool: ConnectionTool, site: string, id: string, edit: { by: string; at?: string; body?: string | ((before: string) => string) }): void {
  const page = publishedPage(tool, site, id) as PlayedPage | undefined;
  if (!page) throw new Error(`no page ${id} afk published at ${tool} ${site}`);
  // The editor opens the page as Confluence first read it: a file it found no file for stays unfound.
  const opened = [...page.unfound].reduce((b, name) => b.replaceAll(`ri:filename="${name}"`, 'ri:filename="UNKNOWN_ATTACHMENT"'), page.body);
  const body = typeof edit.body === "function" ? edit.body(opened) : (edit.body ?? opened);
  Object.assign(page, { version: page.version + 1, by: edit.by, at: edit.at ?? new Date().toISOString(), body });
}

/**
 * For tests: a page someone made by hand at a site (AFK-14937), as a page
 * pasted into Confluence before afk published there: at `version`, made by
 * `createdBy` and last changed by `by`. afk may take it over, and then
 * writes it as one of its own.
 */
export function playHandPage(
  tool: ConnectionTool,
  site: string,
  page: { id: string; space: string; parent: string; title: string; body: string; createdBy: string; by?: string; version?: number; at?: string; slowMs?: number },
): void {
  publishedAt(tool, site).push({
    id: page.id,
    space: page.space,
    parent: page.parent,
    title: page.title,
    body: page.body,
    version: page.version ?? 1,
    by: page.by ?? page.createdBy,
    at: page.at ?? new Date().toISOString(),
    files: new Map(),
    unfound: new Set(),
    createdBy: page.createdBy,
    slowMs: page.slowMs,
  });
}

/** What the team does to one of afk's issues, as `playTeam` plays it. */
export type TeamAct =
  | { state: string; reason?: string }
  | { reply: string; author: string }
  | { label: string; on: boolean }
  | { deleted: true }
  | { moved: string }
  | { movedAway: true };

/**
 * For tests: play the team's act on one of afk's issues at a place (AFK-2656),
 * stamped `at` (now where absent), as the tracker would show it at the next
 * look.
 */
export function playTeam(tool: ConnectionTool, place: string, key: string, act: TeamAct, at = new Date().toISOString()): void {
  const issue = playedAt(tool, place)?.issues.find((i) => i.key === key);
  if (!issue) throw new Error(`no issue ${key} at ${tool} ${place}`);
  if ("state" in act) issue.state = act.state;
  if ("reply" in act) issue.comments.push({ author: act.author, body: act.reply, at });
  if ("label" in act) issue.labels = act.on ? [...new Set([...issue.labels, act.label])] : issue.labels.filter((l) => l !== act.label);
  if ("deleted" in act) issue.gone = "deleted";
  if ("movedAway" in act) issue.gone = "away";
  if ("moved" in act) {
    issue.was = issue.key;
    issue.key = act.moved;
  }
  issue.updatedAt = at;
}

/** The credential's text: its `value`, or its only field. */
function credentialText(credential: Record<string, string>): string {
  return credential.value ?? credential.token ?? Object.values(credential)[0] ?? "";
}

/** What the credential's lines say, by key. */
function lines(credential: Record<string, string>): Map<string, string> {
  const said = new Map<string, string>();
  for (const line of credentialText(credential).split("\n")) {
    const m = /^\s*([a-z]+)\s*:\s*(.+?)\s*$/i.exec(line);
    if (m) said.set(m[1].toLowerCase(), m[2]);
  }
  return said;
}

/**
 * The pages a credential's `page:` lines say its wiki holds (AFK-9816), and
 * after them the blog posts its `blog:` lines say (AFK-10336).
 */
function pagesSaid(credential: Record<string, string>): { space: string; id: string; title: string; parent: string | null; text: string; blog: boolean }[] {
  return credentialText(credential)
    .split("\n")
    .map((line) => /^\s*(page|blog)\s*:\s*(.+)$/i.exec(line))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => {
      const [space = "", id = "", title = "", parent = "-", ...text] = m[2].split("|").map((x) => x.trim());
      return { space, id, title, parent: parent === "-" ? null : parent, text: text.join(" | ").replace(/\\n/g, "\n"), blog: m[1].toLowerCase() === "blog" };
    })
    .filter((p) => p.space && p.id && p.title);
}

/**
 * A page a `page:` line says, as one someone made by hand that an artefact
 * may take over (AFK-14937), so a copy of afk shows the takeover without a
 * test playing it: its version and change time from a `page-version:` line,
 * and who made it and who changed it last from a `page-by:` line,
 * `<id> | <made by> | <changed by>`.
 */
function saidHandPage(ctx: ConnectionContext, id: string): HandPage | null {
  const page = pagesSaid(ctx.credential).find((p) => p.id === id);
  if (!page) return null;
  const version = versionsSaid(ctx.credential).get(id);
  const by = byLine(ctx.credential, id);
  const url = `https://${siteAlone(ctx.place)}/wiki/spaces/${page.space}/pages/${id}`;
  return { pageId: id, version: version?.version ?? 1, title: page.title, space: page.space, parent: page.parent, createdBy: by[0] ?? null, editedBy: by[1] ?? null, editedAt: version?.changedAt ?? null, url };
}

/** The body of a page a `page:` line says, as its storage (AFK-14937). */
function saidBody(credential: Record<string, string>, id: string): { body: string } | undefined {
  const page = pagesSaid(credential).find((p) => p.id === id);
  return page && { body: page.text };
}

/** A `page-by:` line's names for a page: who made it, then who changed it last. */
function byLine(credential: Record<string, string>, id: string): string[] {
  for (const line of credentialText(credential).split("\n")) {
    const m = /^\s*page-by\s*:\s*(.+)$/i.exec(line);
    const [said = "", ...names] = m ? m[1].split("|").map((x) => x.trim()) : [];
    if (said === id) return names;
  }
  return [];
}

/** A `page-version:` line's version and change time for each page id (AFK-10335). */
function versionsSaid(credential: Record<string, string>): Map<string, { version: number; changedAt?: string }> {
  const said = new Map<string, { version: number; changedAt?: string }>();
  for (const line of credentialText(credential).split("\n")) {
    const m = /^\s*page-version\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    const [id = "", version = "", when = ""] = m[1].split("|").map((x) => x.trim());
    const at = when ? new Date(when) : null;
    if (id && /^\d+$/.test(version)) said.set(id, { version: Number(version), ...(at && !Number.isNaN(at.getTime()) ? { changedAt: at.toISOString() } : {}) });
  }
  return said;
}

/** A `page-labels:` line's labels for each page id (AFK-10335). */
function labelsSaid(credential: Record<string, string>): Map<string, string[]> {
  const said = new Map<string, string[]>();
  for (const line of credentialText(credential).split("\n")) {
    const m = /^\s*page-labels\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    const [id = "", ...rest] = m[1].split("|").map((x) => x.trim());
    if (id) said.set(id, rest.join("|").split(",").map((l) => l.trim()).filter(Boolean));
  }
  return said;
}

/**
 * A played page's address, in the form Confluence gives one
 * (`https://<site>/wiki/spaces/KEY/pages/ID/Title+words`), so the address a
 * read hands back is one `read_wiki_page` takes by `url` (AFK-10334).
 */
function pageAddress(place: string, page: { space: string; id: string; title: string }): string {
  return `https://${place.split("/")[0]}/wiki/spaces/${encodeURIComponent(page.space)}/pages/${page.id}/${encodeURIComponent(page.title).replace(/%20/g, "+")}`;
}

/** The fixtures a test adapter's attachments serve, committed beside it and traced into the hub's build. */
export function fixturesDir(cwd = process.cwd()): string {
  return path.join(/*turbopackIgnore: true*/ cwd, "src", "lib", "connections", "wiki-fixtures");
}

/** The files a credential's `attachment:` lines say hang on its pages (AFK-10338). */
function attachmentsSaid(credential: Record<string, string>): { page: string; id: string; name: string; mediaType: string; size: number | null; fixture: string | null }[] {
  return credentialText(credential)
    .split("\n")
    .map((line) => /^\s*attachment\s*:\s*(.+)$/i.exec(line)?.[1])
    .filter((said): said is string => !!said)
    .map((said) => {
      const [page = "", id = "", name = "", mediaType = "", size = "-", fixture = "-"] = said.split("|").map((x) => x.trim());
      return { page, id, name, mediaType, size: /^\d+$/.test(size) ? Number(size) : null, fixture: fixture === "-" ? null : fixture };
    })
    .filter((a) => a.page && a.id && a.name);
}

/** A fixture's bytes, named only as a file in the fixtures directory, never as a path. */
function fixtureBytes(name: string): Uint8Array {
  const dir = fixturesDir();
  if (!readdirSync(/*turbopackIgnore: true*/ dir).includes(name)) throw new ConnectionRefused(`The test adapter has no fixture ${name}.`);
  return new Uint8Array(readFileSync(/*turbopackIgnore: true*/ path.join(dir, name)));
}

/** A page afk published, at the address Confluence gives one. */
function publishedAddress(ctx: ConnectionContext, page: { id: string; space: string; title: string }): string {
  return pageAddress(siteAlone(ctx.place), page);
}

/** Whether a `page:` line's text is storage format rather than plain text: it holds a tag. */
const isStorage = (text: string) => /<[A-Za-z!/]/.test(text);

const STATES: Record<string, IssueState> = { open: "open", "to do": "open", "in review": "open", done: "done", "won't do": "wont_do", "wont do": "wont_do" };

/** Who the stand-in says afk is, as `whoAmI` names a service account, an app or a person. */
function selfOf(credential: Record<string, string>): string {
  const said = lines(credential);
  return said.get("service") ?? said.get("app") ?? said.get("atlassian") ?? credential.email?.trim() ?? "afk-test";
}

export function testAdapter(tool: ConnectionTool): ConnectionAdapter {
  const kind = TOOLS[tool].kind;
  const adapter: ConnectionAdapter = {
    tool,
    capabilities: {
      identity: true,
      confidential: kind === "tracker" ? "restricted" : null,
      publicTracker: kind === "tracker" ? "declared" : null,
    },
    async whoAmI(ctx) {
      const said = lines(ctx.credential);
      const refused = said.get("refuse");
      if (refused) throw new Error(refused);
      const lapses = said.get("lapses");
      const lapsesAt = lapses && !Number.isNaN(Date.parse(lapses)) ? new Date(Date.parse(lapses)).toISOString() : null;
      const customer = said.get("customer");
      if (customer) throw new ConnectionRefused(customerRefusal(customer, ctx.place.split("/")[0]));
      const email = ctx.credential.email?.trim();
      const who: WhoAmI = said.has("atlassian")
        ? { kind: "atlassian", name: said.get("atlassian")! }
        : said.has("app")
          ? { kind: "app", name: said.get("app")! }
          : said.has("service") || !email
            ? { kind: "service", name: said.get("service") ?? "afk-test" }
            : { kind: "atlassian", name: email };
      return { ...who, lapsesAt, ...(said.has("public") ? { public: /^(yes|true)$/i.test(said.get("public")!) } : {}) };
    },
  };
  if (kind === "code") {
    adapter.code = {
      async readRepo(ctx, repo) {
        const local = repos.get(`${ctx.tool} ${repo}`);
        return local ? { url: local.dir } : { url: `stub://${ctx.tool}/${repo}` };
      },
      async sizeOf(ctx, repo) {
        return repos.get(`${ctx.tool} ${repo}`)?.bytes ?? null;
      },
    };
  }
  if (kind === "tracker") {
    const file = (confidential: boolean) => async (ctx: ConnectionContext, issue: { title: string; body: string; fields?: Record<string, string> }) => {
      const p = placeOf(ctx);
      const key = `TEST-${p.issues.length + 1}`;
      const labels = (issue as { fields?: Record<string, string> }).fields?.labels?.split(",").map((l) => l.trim()).filter(Boolean) ?? [];
      p.issues.push({ key, title: issue.title, body: issue.body, confidential, state: "Open", updatedAt: new Date().toISOString(), comments: [], labels, reporter: selfOf(ctx.credential) });
      return { key, url: `stub://${ctx.tool}/${ctx.place}/${key}` };
    };
    adapter.tracker = {
      // What its credential's `types:` and `labels:` lines say, each comma-separated, a type's required fields after a colon: `types: Task: components; Bug`.
      async describe(ctx) {
        const said = lines(ctx.credential);
        const listed = (v: string | undefined, by: string) => (v ?? "").split(by).map((x) => x.trim()).filter(Boolean);
        return {
          issueTypes: listed(said.get("types"), ";").map((t) => {
            const [name, required] = t.split(":");
            return { name: name.trim(), required: listed(required, ",") };
          }),
          labels: listed(said.get("labels"), ","),
        };
      },
      file: file(false),
      fileConfidentially: file(true),
      async comment(ctx, key, body) {
        const issue = placeOf(ctx).issues.find((i) => i.key === key && !i.gone);
        if (!issue) throw new Error(`${key} is not an issue afk filed`);
        const at = new Date().toISOString();
        issue.comments.push({ author: selfOf(ctx.credential), body, at });
        issue.updatedAt = at;
      },
      // afk's issues, as a tracker reads them: those the credential filed, unless `alone` (AFK-12462), and those `also` names (AFK-12404).
      async changedSince(ctx, since, also = [], alone = false) {
        return placeOf(ctx)
          .issues.filter((i) => i.updatedAt > since && !i.gone && ((!alone && i.reporter === selfOf(ctx.credential)) || also.includes(i.key)))
          .map((i) => {
            const state = STATES[i.state.toLowerCase()] ?? "open";
            const reason = state === "wont_do" ? i.state : undefined;
            return { key: i.key, state, raw: i.state, ...(reason ? { reason } : {}), updatedAt: i.updatedAt, comments: i.comments.filter((c) => c.at > since) };
          });
      },
      async pausedBy(ctx, label, also = [], alone = false) {
        const afks = (i: Played["issues"][number]) => (!alone && i.reporter === selfOf(ctx.credential)) || also.includes(i.key);
        return placeOf(ctx).issues.find((i) => !i.gone && afks(i) && STATES[i.state.toLowerCase()] === "open" && i.labels.includes(label))?.key ?? null;
      },
      async look(ctx, key) {
        const issue = placeOf(ctx).issues.find((i) => i.key === key || i.was === key);
        if (!issue || issue.gone === "deleted") return { found: false, why: `${key} was deleted` };
        if (issue.gone === "away") return { found: false, why: `${key} was moved out of ${ctx.place}` };
        return { found: true, key: issue.key, url: `stub://${ctx.tool}/${ctx.place}/${issue.key}` };
      },
      stateOf(raw) {
        return STATES[raw.toLowerCase()] ?? "open";
      },
      async close(ctx, key, as) {
        const issue = placeOf(ctx).issues.find((i) => i.key === key && !i.gone);
        if (!issue) throw new ConnectionRefused(`${key} is not an issue afk filed`);
        issue.state = as === "done" ? "Done" : "Won't do";
        issue.updatedAt = new Date().toISOString();
      },
    };
  }
  if (kind === "wiki") {
    adapter.wiki = {
      async putPage(ctx, page) {
        const p = placeOf(ctx);
        const held = page.id ? p.pages.find((x) => x.id === page.id) : undefined;
        if (page.id && !held) throw new Error(`page ${page.id} is not one afk made`);
        if (held) Object.assign(held, { parent: page.parent, title: page.title, body: page.body });
        const id = held?.id ?? String(p.pages.length + 1);
        if (!held) p.pages.push({ id, parent: page.parent, title: page.title, body: page.body });
        return { id, url: `stub://${ctx.tool}/${ctx.place}/pages/${id}` };
      },
      async readPage(ctx, id) {
        const page = placeOf(ctx).pages.find((x) => x.id === id);
        if (!page) throw new Error(`no page ${id}`);
        return { title: page.title, body: page.body };
      },
    };
    adapter.publish = {
      async parent(ctx, space, parent) {
        checkPlace(space, parent);
        const said = pagesSaid(ctx.credential);
        const mine = publishedAt(ctx.tool, siteAlone(ctx.place));
        if (!said.some((p) => p.space.toUpperCase() === space.toUpperCase()) && !mine.some((p) => p.space === space)) {
          throw new ConnectionRefused(`Confluence has no space ${space} that afk's account can see.`);
        }
        const page = said.find((p) => p.id === parent) ?? mine.find((p) => p.id === parent);
        if (!page) throw new ConnectionRefused(`There is no page ${parent} afk's account can see in ${space}.`);
        if (page.space.toUpperCase() !== space.toUpperCase()) throw new ConnectionRefused(`Page ${parent} is in space ${page.space}, not ${space}.`);
        return { title: page.title };
      },
      async page(ctx, id) {
        const page = publishedAt(ctx.tool, siteAlone(ctx.place)).find((p) => p.id === id);
        return page ? { version: page.version, space: page.space, by: page.by, at: page.at, url: publishedAddress(ctx, page) } : null;
      },
      async handPage(ctx, id) {
        const page = publishedAt(ctx.tool, siteAlone(ctx.place)).find((p) => p.id === id);
        if (!page) return saidHandPage(ctx, id);
        const createdBy = page.createdBy ?? selfOf(ctx.credential);
        const read = { pageId: page.id, version: page.version, title: page.title, space: page.space, parent: page.parent, createdBy, editedBy: page.by, editedAt: page.at, url: publishedAddress(ctx, page) };
        // The page as it stood when asked, answered late.
        if (page.slowMs) await new Promise((done) => setTimeout(done, page.slowMs));
        return read;
      },
      async body(ctx, id, maxBytes) {
        const page = publishedAt(ctx.tool, siteAlone(ctx.place)).find((p) => p.id === id) ?? saidBody(ctx.credential, id);
        if (!page) return null;
        if (Buffer.byteLength(page.body) > maxBytes) throw new ConnectionRefused(`Page ${id} is past ${maxBytes} bytes, so afk didn't read it back.`);
        return page.body;
      },
      async create(ctx, page) {
        const site = siteAlone(ctx.place);
        const mine = publishedAt(ctx.tool, site);
        // As Confluence refuses a title its space already has, in its own words.
        if (mine.some((p) => p.space === page.space && p.title === page.title) || pagesSaid(ctx.credential).some((p) => p.space === page.space && p.title === page.title)) {
          throw new Error(`Making the page ${page.title} in ${page.space}: Confluence said 400 A page with this title already exists: A page already exists with the same TITLE in this space`);
        }
        const made: PlayedPage = { ...page, id: String(90001 + mine.length), version: 1, by: selfOf(ctx.credential), at: new Date().toISOString(), files: new Map(), unfound: new Set(filesNamed(page.body)) };
        mine.push(made);
        return { id: made.id, version: 1, url: publishedAddress(ctx, made) };
      },
      async update(ctx, page) {
        const held = publishedAt(ctx.tool, siteAlone(ctx.place)).find((p) => p.id === page.id);
        if (!held) throw new Error(`Writing page ${page.id}: Confluence said 404`);
        // Confluence takes only the version after the one a page stands at.
        if (page.version !== held.version + 1) throw new Error(`Writing page ${page.id}: Confluence said 409 Version must be incremented on update. Current version is: ${held.version}`);
        for (const name of filesNamed(page.body)) if (!held.files.has(name)) held.unfound.add(name);
        Object.assign(held, { space: page.space, parent: page.parent, title: page.title, body: page.body, version: page.version, by: selfOf(ctx.credential), at: new Date().toISOString() });
        return { version: held.version, url: publishedAddress(ctx, held) };
      },
      async attach(ctx, pageId, file) {
        const held = publishedAt(ctx.tool, siteAlone(ctx.place)).find((p) => p.id === pageId);
        if (!held) throw new Error(`Attaching ${file.name} to page ${pageId}: Confluence said 404`);
        const refused = lines(ctx.credential).get("attaching");
        if (refused) throw new Error(`Attaching ${file.name} to page ${pageId}: Confluence said 403 ${refused}`);
        held.files.set(file.name, file.bytes.byteLength);
      },
    };
    adapter.wikiRead = {
      // As Confluence's CQL would answer (AFK-10336): the same patterns refused, then each filter played on the lines.
      async search(ctx, spaces, query, limit, filters = {}) {
        searchCql(spaces, query, filters);
        const held = new Set(spaces.map((k) => k.toUpperCase()));
        const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const all = pagesSaid(ctx.credential);
        const versions = versionsSaid(ctx.credential);
        const labels = labelsSaid(ctx.credential);
        const changed = (id: string) => versions.get(id)?.changedAt ?? "";
        const beneath = (id: string, top: string): boolean => {
          const parent = all.find((p) => p.id === id)?.parent;
          return !!parent && (parent === top || beneath(parent, top));
        };
        const found = all.filter(
          (p) =>
            held.has(p.space.toUpperCase()) &&
            (!p.blog || filters.blogPosts) &&
            words.every((w) => `${p.title} ${isStorage(p.text) ? storagePlain(p.text) : p.text}`.toLowerCase().includes(w)) &&
            (filters.labels ?? []).every((l) => (labels.get(p.id) ?? []).filter((x) => !x.startsWith("my:")).includes(l)) &&
            (filters.title === undefined || p.title === filters.title) &&
            (filters.since === undefined || (!!changed(p.id) && changed(p.id).slice(0, 10) >= filters.since)) &&
            (filters.under === undefined || beneath(p.id, filters.under)),
        );
        if (filters.newestFirst) found.sort((a, b) => changed(b.id).localeCompare(changed(a.id)));
        return found
          .slice(0, limit)
          .map((p) => ({ id: p.id, title: p.title, space: p.space, excerpt: (isStorage(p.text) ? storagePlain(p.text) : p.text.replace(/\s+/g, " ")).slice(0, 300), url: pageAddress(ctx.place, p), ...(changed(p.id) ? { changedAt: changed(p.id) } : {}), type: p.blog ? ("blog post" as const) : ("page" as const) }));
      },
      async pageSpace(ctx, id) {
        if (!PAGE_ID.test(id)) throw new ConnectionRefused(`${id} is not a Confluence page's id.`);
        const page = pagesSaid(ctx.credential).find((p) => p.id === id);
        return page ? { id: page.id, title: page.title, space: page.space } : null;
      },
      async page(ctx, which, spaces) {
        const all = pagesSaid(ctx.credential).filter((p) => "id" in which || !p.blog);
        const page = "id" in which ? all.find((p) => p.id === which.id) : all.find((p) => p.space.toUpperCase() === which.space.toUpperCase() && p.title === which.title);
        if (!page) return null;
        if (!spaces.some((k) => k.toUpperCase() === page.space.toUpperCase())) return { outside: page.space, title: page.title };
        const said = versionsSaid(ctx.credential).get(page.id);
        const ancestors: string[] = [];
        const seen = new Set([page.id]);
        for (let up = all.find((p) => p.id === page.parent); up && !seen.has(up.id); up = all.find((p) => p.id === up!.parent)) {
          seen.add(up.id);
          ancestors.unshift(up.title);
        }
        return {
          id: page.id,
          title: page.title,
          space: page.space,
          text: isStorage(page.text) ? storageMarkdown(page.text, { space: page.space }) : page.text,
          url: pageAddress(ctx.place, page),
          version: said?.version ?? 1,
          ...(said?.changedAt ? { changedAt: said.changedAt } : {}),
          ancestors,
          labels: labelsSaid(ctx.credential).get(page.id) ?? [],
          children: all.filter((p) => !p.blog && p.parent === page.id).map((p) => ({ id: p.id, title: p.title })),
          moreChildren: false,
          attachments: attachmentsSaid(ctx.credential)
            .filter((a) => a.page === page.id)
            .map((a) => ({ id: a.id, name: a.name, mediaType: a.mediaType, size: a.size ?? (a.fixture ? fixtureBytes(a.fixture).byteLength : null) }))
            .slice(0, 100),
          moreAttachments: attachmentsSaid(ctx.credential).filter((a) => a.page === page.id).length > 100,
        };
      },
      async attachment(ctx, which, spaces) {
        const files = attachmentsSaid(ctx.credential);
        const named = "id" in which ? files.find((a) => a.id === which.id) : undefined;
        const pageId = named?.page ?? ("page" in which ? which.page : "");
        const page = pagesSaid(ctx.credential).find((p) => p.id === pageId);
        if (!page) return null;
        const name = named?.name ?? ("name" in which ? which.name : "");
        if (!spaces.some((k) => k.toUpperCase() === page.space.toUpperCase())) return { outside: page.space, page: page.title, name };
        const file = named ?? files.find((a) => a.page === page.id && a.name === name);
        if (!file) return null;
        const size = file.size ?? (file.fixture ? fixtureBytes(file.fixture).byteLength : null);
        return { id: file.id, name: file.name, mediaType: file.mediaType, size, page: { id: page.id, title: page.title }, space: page.space };
      },
      async download(ctx, file, maxBytes) {
        const said = attachmentsSaid(ctx.credential).find((a) => a.id === file.id);
        if (!said?.fixture) throw new ConnectionRefused(`The test adapter holds no bytes for ${file.name}.`);
        const bytes = fixtureBytes(said.fixture);
        if (bytes.byteLength > maxBytes) throw new ConnectionRefused(sizeWords(file.name, bytes.byteLength));
        return bytes;
      },
    };
  }
  return adapter;
}
