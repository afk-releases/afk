import { adf, adfText, atl, atlError, siteOf, whoIs } from "./atlassian";
import {
  ConnectionRefused,
  NoConfidentialRoute,
  type ConnectionAdapter,
  type ConnectionContext,
  type IssueChange,
  type IssueDraft,
  type IssueRef,
  type IssueState,
  type TrackerPort,
} from "./types";

/**
 * Jira's tracker adapter (AFK-2652), as afk's service account or a
 * person's API token (AFK-9813) in one project, the connection's place
 * (`harbour-foods.atlassian.net/PAY`).
 *
 * It files with the Working agreement's issue type, required fields and
 * labels, read against the project's create screen; comments; lists afk's
 * own issues updated since a look; and maps Jira's states to the three a
 * linked todo follows. Its confidential route is a restricted security
 * level, which the project offers or doesn't: Jira Free has none, and the
 * project's admin must grant afk *Set issue security*. Where it offers
 * none, a confidential filing is refused with `NoConfidentialRoute`.
 */

const API = "jira" as const;

/** The draft's fields afk reads itself, never as a field of the create screen. */
const ISSUE_TYPE = ["issue_type", "issuetype", "issue type"];
const SECURITY = "security";
/** Fields Jira fills itself, or afk always sets, which a required-field check never asks the draft for. */
const SET_BY_AFK = new Set(["project", "issuetype", "summary", "description", "reporter", "security"]);

/** Resolutions and statuses that close an issue as not wanted, across Jira's templates and a site's own words. */
const WONT = /^(won'?t\s*(do|fix)|wontfix|duplicated?|declined|rejected|cancell?ed|obsolete|cannot reproduce|can't reproduce|not a bug|invalid|abandoned|incomplete|not needed)$/i;

interface CreateField {
  fieldId: string;
  key?: string;
  name: string;
  required: boolean;
  hasDefaultValue?: boolean;
  schema?: { type?: string; items?: string; system?: string };
  allowedValues?: { id: string; name?: string; value?: string }[];
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const listOf = (v: string) =>
  v
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** A page of Jira's createmeta, whichever name its list goes by. */
function pageOf<T>(data: unknown, ...names: string[]): T[] {
  const d = (data ?? {}) as Record<string, unknown>;
  for (const n of names) if (Array.isArray(d[n])) return d[n] as T[];
  return [];
}

/** Every page of a createmeta list, until Jira gives an empty page, its last, or its total (AFK-8984). */
async function everyPage<T>(ctx: ConnectionContext, path: string, what: string, ...names: string[]): Promise<T[]> {
  const all: T[] = [];
  for (let startAt = 0; ; ) {
    const r = await atl<unknown>(ctx, API, "GET", `${path}?maxResults=200&startAt=${startAt}`);
    if (r.status !== 200) throw atlError(API, what, r);
    const page = pageOf<T>(r.data, ...names);
    all.push(...page);
    startAt += page.length;
    // Jira's own signal ends the walk, never a page shorter than asked: it may give fewer a page than maxResults.
    const data = (r.data ?? {}) as { total?: unknown; isLast?: unknown };
    const total = typeof data.total === "number" ? data.total : null;
    if (page.length === 0 || data.isLast === true || (total !== null && startAt >= total)) return all;
  }
}

function issueTypes(ctx: ConnectionContext, key: string): Promise<{ id: string; name: string; untranslatedName?: string; subtask?: boolean }[]> {
  return everyPage(ctx, `/issue/createmeta/${encodeURIComponent(key)}/issuetypes`, `Reading ${key}'s issue types failed`, "issueTypes", "values");
}

function createFields(ctx: ConnectionContext, key: string, typeId: string): Promise<CreateField[]> {
  return everyPage(ctx, `/issue/createmeta/${encodeURIComponent(key)}/issuetypes/${encodeURIComponent(typeId)}`, `Reading ${key}'s create screen failed`, "fields", "results", "values");
}

/** A draft's value as the field's schema takes it. */
function valueFor(field: CreateField, raw: string): unknown {
  const type = field.schema?.type;
  const pick = (v: string) => {
    const allowed = field.allowedValues?.find((a) => same(a.name ?? a.value ?? "", v));
    if (field.allowedValues?.length && !allowed) {
      const offered = field.allowedValues.map((a) => a.name ?? a.value).join(", ");
      throw new ConnectionRefused(`${field.name} takes ${offered}, not ${v}, so afk didn't file it.`);
    }
    return allowed ? { id: allowed.id } : field.schema?.items === "option" || type === "option" ? { value: v } : { name: v };
  };
  if (type === "array") {
    const items = listOf(raw);
    return field.schema?.items === "string" ? items : items.map(pick);
  }
  if (type === "string") return raw;
  if (type === "number") {
    const n = Number(raw);
    if (Number.isNaN(n)) throw new ConnectionRefused(`${field.name} takes a number, not ${raw}, so afk didn't file it.`);
    return n;
  }
  if (type === "user") return { accountId: raw };
  if (type === "date" || type === "datetime") return raw;
  return pick(raw);
}

/**
 * What afk sends to file a draft in the project: the issue type it names
 * (Task where it names none), each field it names, read against the
 * create screen by id or by name, and every required field the screen
 * fills by no default. `confidential` adds the security level.
 */
async function fieldsFor(ctx: ConnectionContext, issue: IssueDraft, confidential: boolean): Promise<Record<string, unknown>> {
  const { key } = siteOf(ctx.place);
  const draft = Object.entries(issue.fields ?? {}).filter(([, v]) => v.trim());
  const typeName = draft.find(([k]) => ISSUE_TYPE.some((t) => same(t, k)))?.[1] ?? "Task";
  const types = (await issueTypes(ctx, key)).filter((t) => !t.subtask);
  const type = types.find((t) => same(t.name, typeName) || same(t.untranslatedName ?? "", typeName));
  if (!type) throw new ConnectionRefused(`${key} has no issue type ${typeName}: it offers ${types.map((t) => t.name).join(", ") || "none afk may create"}.`);
  const screen = await createFields(ctx, key, type.id);
  const fields: Record<string, unknown> = {
    project: { key },
    issuetype: { id: type.id },
    summary: issue.title,
    description: adf(issue.body),
  };
  for (const [name, raw] of draft) {
    if (ISSUE_TYPE.some((t) => same(t, name)) || same(name, SECURITY)) continue;
    const field = screen.find((f) => same(f.fieldId, name) || (f.key && same(f.key, name)) || same(f.name, name));
    if (!field) throw new ConnectionRefused(`${key}'s ${type.name} has no field ${name} afk may set, so afk didn't file it.`);
    fields[field.fieldId] = valueFor(field, raw);
  }
  const missing = screen.filter((f) => f.required && !f.hasDefaultValue && !SET_BY_AFK.has(f.fieldId) && !(f.fieldId in fields));
  if (missing.length) throw new ConnectionRefused(`${key}'s ${type.name} needs ${missing.map((f) => f.name).join(", ")}, so afk didn't file it.`);
  if (confidential) {
    const levels = screen.find((f) => f.fieldId === SECURITY)?.allowedValues ?? [];
    if (!levels.length) {
      throw new NoConfidentialRoute(
        `${key} offers afk no security level, so afk didn't file it: Jira Free has none, and elsewhere the project's admin grants afk Set issue security.`,
      );
    }
    const named = draft.find(([k]) => same(k, SECURITY))?.[1];
    const level = named ? levels.find((l) => same(l.name ?? "", named.replace(/^security-level\s+/i, ""))) : levels.length === 1 ? levels[0] : undefined;
    if (!level) {
      const offered = levels.map((l) => l.name).join(", ");
      // The project has a route: the agreement names a level it lacks, or none of several, so this is the agreement's to fix, not a reason to send a card.
      throw new ConnectionRefused(named ? `${key} has no security level ${named}: it offers ${offered}.` : `Say which of ${key}'s security levels afk files under: ${offered}.`);
    }
    fields.security = { id: level.id };
  }
  return fields;
}

async function file(ctx: ConnectionContext, issue: IssueDraft, confidential: boolean): Promise<IssueRef> {
  const { site, key } = siteOf(ctx.place);
  const r = await atl<{ key: string }>(ctx, API, "POST", "/issue", { fields: await fieldsFor(ctx, issue, confidential) });
  if (r.status !== 201) throw atlError(API, `Filing an issue in ${key} failed`, r);
  return { key: r.data.key, url: `https://${site}/browse/${r.data.key}` };
}

/** An issue key afk addresses, refused where it names another project: a connection reaches its own. */
function keyIn(ctx: ConnectionContext, issueKey: string): string {
  const { key } = siteOf(ctx.place);
  if (!issueKey.toUpperCase().startsWith(`${key.toUpperCase()}-`)) throw new ConnectionRefused(`${issueKey} is outside ${key}, so afk didn't reach it.`);
  return encodeURIComponent(issueKey);
}

interface Status {
  name?: string;
  statusCategory?: { key?: string };
}

/**
 * Jira's word for an issue's state, which `jiraStateOf` reads back:
 * the status, its category's key in brackets, then the resolution where it
 * has one. "Done [done], Won't Do".
 */
export function jiraRaw(status: Status | null | undefined, resolution: { name?: string } | null | undefined): string {
  return `${status?.name ?? "Unknown"} [${status?.statusCategory?.key ?? "new"}]${resolution?.name ? `, ${resolution.name}` : ""}`;
}

/**
 * Jira's states as a linked todo follows them: an issue whose status is in
 * the done category is done, unless its resolution, or its status where it
 * has none (a team-managed project's *Won't do*), says it isn't wanted.
 */
export function jiraStateOf(raw: string): IssueState {
  const m = /^(.*?) \[([a-z-]+)\](?:, (.*))?$/.exec(raw.trim());
  if (!m || m[2] !== "done") return "open";
  const word = (m[3] ?? m[1]).trim();
  return WONT.test(word) ? "wont_do" : "done";
}

type Link = { type?: { name?: string; outward?: string }; outwardIssue?: { key?: string } };
type Found = { key: string; fields: { status?: Status; resolution?: { name?: string } | null; updated: string; issuelinks?: Link[] } };
type Comment = { author?: { displayName?: string }; body?: unknown; created: string };

/** Keys named in one search, so a query stays far inside Jira's length. */
const KEYS_PER_SEARCH = 50;

/** Every issue one JQL search finds, page by page until Jira gives no next one (AFK-8984), or `enough`. */
async function search(ctx: ConnectionContext, jql: string, fields: string[], enough: number): Promise<{ status: number; data: unknown; found: Found[] }> {
  const found: Found[] = [];
  let nextPageToken: string | undefined;
  for (;;) {
    const r = await atl<{ issues: Found[]; nextPageToken?: string; isLast?: boolean }>(ctx, API, "POST", "/search/jql", {
      jql,
      fields,
      maxResults: Math.min(100, enough),
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    if (r.status !== 200) return { status: r.status, data: r.data, found };
    found.push(...r.data.issues);
    nextPageToken = r.data.isLast ? undefined : r.data.nextPageToken;
    if (!nextPageToken || found.length >= enough) return { status: 200, data: r.data, found };
  }
}

/** What afk asks of its issues: the JQL past who and which, the fields, the words a failure opens with, and how many are enough. */
interface AfkSearch {
  where: string;
  fields: string[];
  what: string;
  enough: number;
}

/**
 * afk's issues in the project that match the search: those this account
 * reported, unless `alone` (AFK-12462), and `also`, the keys afk filed under
 * another account before the product's tracker moved to this one
 * (AFK-12404), named fifty to a search.
 */
async function afkIssues(ctx: ConnectionContext, also: readonly string[], s: AfkSearch, alone = false): Promise<Found[]> {
  const { key } = siteOf(ctx.place);
  const found = new Map((alone ? [] : await reported(ctx, key, s)).map((f) => [f.key, f]));
  const keys = [...new Set(also)].filter((k) => !found.has(k) && k.toUpperCase().startsWith(`${key.toUpperCase()}-`));
  for (let i = 0; i < keys.length && found.size < s.enough; i += KEYS_PER_SEARCH) {
    for (const f of await named(ctx, key, keys.slice(i, i + KEYS_PER_SEARCH), s)) found.set(f.key, f);
  }
  return [...found.values()];
}

/** afk's issues in the project that this account reported and match the search. */
async function reported(ctx: ConnectionContext, key: string, s: AfkSearch): Promise<Found[]> {
  const own = await search(ctx, `project = "${key}" AND reporter = currentUser() AND ${s.where}`, s.fields, s.enough);
  if (own.status !== 200) throw atlError(API, s.what, own);
  return own.found;
}

/**
 * One batch of afk's keys, asked by name. Jira refuses a search naming a key
 * it can't find, so a refused batch is asked again with only the keys that
 * still answer; one that doesn't is left to the hourly look, which marks it
 * gone.
 */
async function named(ctx: ConnectionContext, project: string, keys: readonly string[], s: AfkSearch): Promise<Found[]> {
  const ask = (batch: readonly string[]) => search(ctx, `project = "${project}" AND key in (${batch.map((k) => `"${k}"`).join(", ")}) AND ${s.where}`, s.fields, s.enough);
  let r = await ask(keys);
  if (r.status === 400) {
    const still = await answering(ctx, keys);
    if (still.length === 0) return [];
    r = await ask(still);
  }
  if (r.status !== 200) throw atlError(API, s.what, r);
  return r.found;
}

/** The keys Jira still answers by: a deleted one, or one moved out of afk's sight, gives 404. */
async function answering(ctx: ConnectionContext, keys: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const k of keys) {
    const r = await atl(ctx, API, "GET", `/issue/${keyIn(ctx, k)}?fields=status`);
    if (r.status === 200) out.push(k);
    else if (r.status !== 404) throw atlError(API, `Reading ${k} failed`, r);
  }
  return out;
}

/** Why an issue closed as won't do, naming the issue a duplicate duplicates. */
function reasonOf(found: Found, state: IssueState): string | undefined {
  if (state !== "wont_do") return undefined;
  const word = found.fields.resolution?.name ?? found.fields.status?.name ?? "";
  if (!/^duplicated?$/i.test(word)) return word || undefined;
  const of = (found.fields.issuelinks ?? []).find((l) => /duplicate/i.test(l.type?.name ?? "") && l.outwardIssue?.key)?.outwardIssue?.key;
  return of ? `Duplicate of ${of}` : word;
}

async function comments(ctx: ConnectionContext, key: string, since: number): Promise<IssueChange["comments"]> {
  const all: Comment[] = [];
  // Every page, until Jira has given its total (AFK-8984).
  for (let startAt = 0; ; ) {
    const r = await atl<{ comments: Comment[]; total: number }>(ctx, API, "GET", `/issue/${keyIn(ctx, key)}/comment?orderBy=created&maxResults=100&startAt=${startAt}`);
    if (r.status !== 200) throw atlError(API, `Reading ${key}'s comments failed`, r);
    all.push(...r.data.comments);
    startAt += r.data.comments.length;
    if (r.data.comments.length === 0 || startAt >= r.data.total) break;
  }
  return all
    .filter((c) => Date.parse(c.created) > since)
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
    .map((c) => ({ author: c.author?.displayName ?? "", body: adfText(c.body), at: new Date(Date.parse(c.created)).toISOString() }));
}

/** The transitions an issue offers into the done category, with the resolutions each may set. */
type Transition = { id: string; name: string; to?: Status; fields?: { resolution?: { allowedValues?: { name: string }[] } } };

const tracker: TrackerPort = {
  // The project's issue types from its create screen, each with the fields it requires that afk would fill (AFK-2654) and the security levels it offers, none where the list is empty (AFK-12389). Jira's labels are the site's, so none are read.
  async describe(ctx) {
    const { key } = siteOf(ctx.place);
    const types = (await issueTypes(ctx, key)).filter((t) => !t.subtask);
    const issueTypesOut = [];
    for (const t of types) {
      const fields = await createFields(ctx, key, t.id);
      const required = fields.filter((f) => f.required && !f.hasDefaultValue && !SET_BY_AFK.has(f.key ?? f.fieldId)).map((f) => f.name);
      const securityLevels = (fields.find((f) => f.fieldId === SECURITY)?.allowedValues ?? []).map((l) => l.name ?? "").filter(Boolean);
      issueTypesOut.push({ name: t.name, required, securityLevels });
    }
    return { issueTypes: issueTypesOut, labels: [] };
  },
  file: (ctx, issue) => file(ctx, issue, false),
  fileConfidentially: (ctx, issue) => file(ctx, issue, true),
  async comment(ctx, key, body) {
    const r = await atl(ctx, API, "POST", `/issue/${keyIn(ctx, key)}/comment`, { body: adf(body) });
    if (r.status !== 201) throw atlError(API, `Commenting on ${key} failed`, r);
  },
  async changedSince(ctx, since, also = [], alone = false) {
    const from = Date.parse(since);
    if (Number.isNaN(from)) throw new Error(`${since} is not a time`);
    // JQL reads dates in the account's own time zone, to the minute, so the
    // look asks by minutes ago, a minute wider, and keeps what moved after `since`.
    const minutes = Math.max(1, Math.ceil((Date.now() - from) / 60_000) + 1);
    const found = await afkIssues(ctx, also, {
      where: `updated >= -${minutes}m ORDER BY updated ASC`,
      fields: ["status", "resolution", "updated", "issuelinks"],
      what: `Reading ${siteOf(ctx.place).key}'s issues failed`,
      enough: Infinity,
    }, alone);
    const moved = found.filter((f) => Date.parse(f.fields.updated) > from);
    return Promise.all(
      moved.map(async (f): Promise<IssueChange> => {
        const raw = jiraRaw(f.fields.status, f.fields.resolution);
        const state = jiraStateOf(raw);
        const reason = reasonOf(f, state);
        return {
          key: f.key,
          state,
          raw,
          ...(reason ? { reason } : {}),
          updatedAt: new Date(Date.parse(f.fields.updated)).toISOString(),
          comments: await comments(ctx, f.key, from),
        };
      }),
    );
  },
  // One of afk's open issues carrying the team's stop label (AFK-2656).
  async pausedBy(ctx, label, also = [], alone = false) {
    const found = await afkIssues(ctx, also, {
      where: `labels = "${label.replace(/["\\]/g, "")}" AND statusCategory != Done`,
      fields: ["status"],
      what: `Reading ${siteOf(ctx.place).key}'s issues labelled ${label} failed`,
      enough: 1,
    }, alone);
    return found[0]?.key ?? null;
  },
  // Jira answers an old key with the issue under its new one, and 404 where it was deleted or afk can no longer see it.
  async look(ctx, issueKey) {
    const { key } = siteOf(ctx.place);
    const r = await atl<{ key: string; fields?: { project?: { key?: string } } }>(ctx, API, "GET", `/issue/${encodeURIComponent(issueKey)}?fields=project`);
    if (r.status === 404) return { found: false, why: `${issueKey} can no longer be read (Jira said 404): it was deleted, or moved where afk can't see it` };
    if (r.status !== 200) throw atlError(API, `Reading ${issueKey} failed`, r);
    const project = r.data.fields?.project?.key ?? r.data.key.split("-")[0];
    if (!same(project, key)) return { found: false, why: `${issueKey} was moved to project ${project}, out of ${key}` };
    const { site } = siteOf(ctx.place);
    return { found: true, key: r.data.key, url: `https://${site}/browse/${r.data.key}` };
  },
  stateOf: jiraStateOf,
  async close(ctx, key, as) {
    const r = await atl<{ transitions: Transition[] }>(ctx, API, "GET", `/issue/${keyIn(ctx, key)}/transitions?expand=transitions.fields`);
    if (r.status !== 200) throw atlError(API, `Reading ${key}'s transitions failed`, r);
    const done = r.data.transitions.filter((t) => t.to?.statusCategory?.key === "done");
    const wont = (t: Transition) => WONT.test(t.to?.name ?? "") || WONT.test(t.name);
    const resolutions = (t: Transition) => t.fields?.resolution?.allowedValues ?? [];
    let pick: { transition: Transition; resolution?: string } | undefined;
    if (as === "wont_do") {
      const byStatus = done.find(wont);
      const byResolution = done.map((t) => ({ t, res: resolutions(t).find((v) => WONT.test(v.name)) })).find((x) => x.res);
      pick = byStatus ? { transition: byStatus, resolution: resolutions(byStatus).find((v) => WONT.test(v.name))?.name } : byResolution && { transition: byResolution.t, resolution: byResolution.res!.name };
    } else {
      const t = done.find((x) => !wont(x));
      if (t) pick = { transition: t, resolution: (resolutions(t).find((v) => same(v.name, "Done")) ?? resolutions(t).find((v) => !WONT.test(v.name)))?.name };
    }
    if (!pick) throw new ConnectionRefused(`${key} offers afk no way to close it as ${as === "done" ? "done" : "won't do"}, so afk didn't.`);
    const body = { transition: { id: pick.transition.id }, ...(pick.resolution ? { fields: { resolution: { name: pick.resolution } } } : {}) };
    const moved = await atl(ctx, API, "POST", `/issue/${keyIn(ctx, key)}/transitions`, body);
    if (moved.status !== 204) throw atlError(API, `Closing ${key} failed`, moved);
  },
};

/** Jira: afk's service account, or a person's API token (AFK-9813), in one project, whose publicness the connection declares. */
export const jiraAdapter: ConnectionAdapter = {
  tool: "jira",
  capabilities: { identity: true, confidential: "a restricted security level", publicTracker: "declared" },
  async whoAmI(ctx) {
    const who = await whoIs(ctx, API, "/myself", "Asking Jira who this key belongs to failed");
    // The connection alone, at its site (AFK-9810): each use's check reads its project.
    if (!ctx.place.includes("/")) return who;
    const { key } = siteOf(ctx.place);
    const project = await atl(ctx, API, "GET", `/project/${encodeURIComponent(key)}`);
    if (project.status !== 200) throw new ConnectionRefused(`${who.name} can't see project ${key} (Jira said ${project.status}): its admin adds it to the project.`);
    return who;
  },
  tracker,
};
