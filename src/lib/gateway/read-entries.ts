import type { EgressEntry, EgressRule } from "../cells/types";
import type { EgressEntryRecord } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import { githubRepoOf } from "../git-of-record";
import { remoteOf } from "../git-hosts";

/**
 * What a client's `read` use gives every session on its products, through
 * the gateway (AFK-9815, part P6 of AFK-9778's plan): an inspected entry for
 * each host the use reaches, whose rules put the connection's key in on reads
 * of the use's scope alone. The session never holds the key.
 *
 * - **On GitHub**, github.com takes a git fetch (`info/refs` for
 *   `git-upload-pack`, and its POST) of each repo in scope with the key, and
 *   refuses a push outright; api.github.com takes GET and HEAD under
 *   `/repos/<owner>/<repo>` with the key, and under `/orgs/<owner>` and
 *   `/users/<owner>` where the use reads the whole owner. GraphQL is refused,
 *   since its one POST carries mutations too.
 * - **Search** carries the key only where no repo under the owner is
 *   another client's. A classic token reaches every organization its login
 *   belongs to, so its search carries the key only where every `org:`,
 *   `user:` and `repo:` qualifier names the owner, or a repo in scope, and at
 *   least one does not negated, in a plain conjunction: a search with two
 *   `q`s, a parameter besides `q` and paging (`advanced_search`, labels'
 *   `repository_id`), a parenthesis or an `AND`, `OR` or `NOT`, and any
 *   other, goes out with no key.
 * - **The fence** (the plan's Decided 20): a repo another client's product
 *   names under the owner is read with no key, ahead of every rule that would
 *   put it in, and the owner's own pages go without it too.
 * - **On another git host**, its own entry takes a git fetch of each repo in
 *   scope with the key, and nothing else.
 *
 * A repo or owner name in a key's rule is matched as GitHub spells one
 * (letters, digits, `.`, `_` and `-`), case-insensitively, so no
 * percent-encoded spelling reaches a key, and the gateway reads such an
 * entry's paths normalised.
 *
 * Every regex a use's rules carry is held to {@link READ_REGEX_LIMIT}
 * characters (AFK-10348): Envoy drops a whole listener for one regex past its
 * RE2 limit, and the joined host with it. So each list of names is split
 * across as many rules as keep it there, in order (AFK-10360), and a search
 * whose qualifiers can't be is read with no key. What bounds a use is
 * {@link READ_USE_LIMIT}, on all its rules across the listeners they are
 * copied into: a use whose own names pass it is refused when it is set, and
 * one the fence later takes past it renders nothing.
 */

export const GITHUB_HOST = "github.com";
export const GITHUB_API_HOST = "api.github.com";

/** What one read use reaches, as the orders read it. */
export interface ReadSource {
  /** The GitHub owner, or null for another git host. */
  owner: string | null;
  /** Another git host's origin (`https://gitlab.acme.dev`); on GitHub, `https://github.com`. */
  origin: string;
  /** The repos in scope: names under the owner on GitHub, paths on another host; `all` for a whole owner. */
  repos: string[] | "all";
  /** A classic GitHub token, which reaches every organization its login belongs to (Decided 9). */
  classic: boolean;
  /** The gateway credential put in on the git host (`Basic …`). */
  git: string;
  /** The one put in on api.github.com (`Bearer …`), or null for another host. */
  api: string | null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A name as GitHub spells one: no percent-encoding, slash or anything else a path could be read past. */
const NAME = "[A-Za-z0-9._-]+";
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const READS = ["GET", "HEAD"];

/**
 * A name matched in either case, each ASCII letter as a class of its two
 * (AFK-10348): RE2's `(?i:)` folds k and s to the Kelvin sign and the long s
 * too, multibyte in UTF-8, which costs about four instructions a letter.
 */
function ci(name: string): string {
  return [...name].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : escape(c))).join("");
}

/**
 * The regexes `make` writes for a list of names, or for any name: as many as
 * keep each within {@link READ_REGEX_LIMIT}, the names in order (AFK-10360).
 * None for no names.
 */
function grouped(list: string[] | "all", make: (names: string) => string): string[] {
  if (list === "all") return [make(NAME)];
  const room = READ_REGEX_LIMIT - QUERY_TAIL - make("(?:)").length;
  const out: string[] = [];
  let at: string[] = [];
  let size = 0;
  for (const n of list.map(ci)) {
    if (at.length && size + 1 + n.length > room) {
      out.push(make(`(?:${at.join("|")})`));
      at = [];
    }
    size = at.length ? size + 1 + n.length : n.length;
    at.push(n);
  }
  if (at.length) out.push(make(`(?:${at.join("|")})`));
  return out;
}

/**
 * The rules a GitHub read use puts on github.com: a push refused, a fetch of
 * each repo in scope with the key, and on a use of the whole owner the fenced
 * ones with none, ahead of it. A use naming repos needs no fenced rule, since
 * its keyed ones name none of them (`renderEntries`).
 */
function githubRules(s: ReadSource & { owner: string }, fenced: string[]): EgressRule[] {
  const owner = ci(s.owner);
  const key = [{ header: "authorization", credential: s.git }];
  const repo = (r: string) => `^/${owner}/${r}(?:\\.git)?`;
  const out: EgressRule[] = [
    { methods: [], path: `${repo(NAME)}/git-receive-pack$`, deny: true },
    { methods: [], path: `${repo(NAME)}/info/refs$`, query: { service: "git-receive-pack" }, deny: true },
  ];
  // Nothing put in, so one rule a group holds both of a fetch's requests.
  if (s.repos === "all") for (const path of grouped(fenced, (n) => `${repo(n)}/(?:info/refs|git-upload-pack)$`)) out.push({ methods: [...READS, "POST"], path, bare: true });
  for (const path of grouped(s.repos, (n) => `${repo(n)}/info/refs$`)) out.push({ methods: READS, path, query: { service: "git-upload-pack" }, inject: key });
  for (const path of grouped(s.repos, (n) => `${repo(n)}/git-upload-pack$`)) out.push({ methods: ["POST"], path, inject: key });
  return out;
}

/**
 * The qualifiers a search may name for the key to go in, as a regex over the
 * gateway's reading of `q` (`EgressRule.search`): each one the owner, or a
 * repo in scope, and one at least not negated. It never matches `@!`, the
 * reading of a query that is no plain conjunction.
 */
export function searchRegex(owner: string, repos: string[] | "all"): string {
  const o = escape(owner.toLowerCase());
  const repo = repos === "all" ? `repo:${o}/[a-z0-9._-]+` : `repo:${o}/(?:${repos.map((r) => escape(r.toLowerCase())).join("|")})`;
  const one = repos === "all" ? `(?:(?:org|user):${o}|${repo})` : `(?:${repo})`;
  return `(?:-?${one} )*${one}(?: -?${one})*`;
}

/** The rules a GitHub read use puts on api.github.com: on a use of the whole owner, the fenced repos with no key ahead of the rest. */
function apiRules(s: ReadSource & { owner: string; api: string }, fenced: string[]): EgressRule[] {
  const owner = ci(s.owner);
  const key = [{ header: "authorization", credential: s.api }];
  const out: EgressRule[] = [{ methods: [], path: "^/graphql$", deny: true }];
  const repos = (n: string) => `^/repos/${owner}/${n}(?:/.*)?$`;
  if (s.repos === "all") for (const path of grouped(fenced, repos)) out.push({ methods: READS, path, bare: true });
  for (const path of grouped(s.repos, repos)) out.push({ methods: READS, path, inject: key });
  if (fenced.length) return out;
  if (s.repos === "all") out.push({ methods: READS, path: `^/(?:orgs|users)/${owner}(?:/.*)?$`, inject: key });
  // A fine-grained token and an App installation reach this owner alone (Decided 9), so only a classic token's
  // search, or one held to some repos, is read for its qualifiers; one whose qualifiers no regex can hold goes with no key (AFK-10360).
  if (!s.classic && s.repos === "all") out.push({ methods: READS, path: "^/search/[a-z]+$", inject: key });
  else {
    const search = searchRegex(s.owner, s.repos);
    if (search.length + SEARCH_ANCHOR <= READ_REGEX_LIMIT) out.push({ methods: READS, path: "^/search/[a-z]+$", search, inject: key });
  }
  return out;
}

/** The rules a read use puts on another git host: a fetch of each repo in scope with the key, a push refused. */
function hostRules(s: ReadSource, paths: string[]): EgressRule[] {
  const key = [{ header: "authorization", credential: s.git }];
  return [
    ...grouped(paths, (n) => `^/${n}(?:\\.git)?/info/refs$`).map((path): EgressRule => ({ methods: READS, path, query: { service: "git-upload-pack" }, inject: key })),
    ...grouped(paths, (n) => `^/${n}(?:\\.git)?/git-upload-pack$`).map((path): EgressRule => ({ methods: ["POST"], path, inject: key })),
  ];
}

/** A repo's path on another host, from its URL, without `.git`; null where it isn't on that origin. */
export function hostPath(origin: string, url: string): string | null {
  try {
    const u = new URL(url);
    if (`${u.protocol}//${u.host}`.toLowerCase() !== origin.toLowerCase()) return null;
    const p = u.pathname.replace(/\/+$/, "").replace(/\.git$/, "").replace(/^\/+/, "");
    return p && p.split("/").every((seg) => SAFE_NAME.test(seg)) ? p : null;
  } catch {
    return null;
  }
}

/**
 * The longest regex a read use's rules may carry, in characters (AFK-10348),
 * as the gateway writes it for Envoy: a search's anchored as `^@(?:…)$`, a
 * path with its query's tail. Envoy 1.39.4 loaded a use at this cap, names of
 * k's, with `re2.max_program_size.error_level` at 8,000: written as ASCII
 * classes, an RE2 program is no larger than its regex in characters, so this
 * stays well inside the gateway's `RE2_PROGRAM_LIMIT` (`cell-agent/gateway.mts`).
 */
export const READ_REGEX_LIMIT = 8_000;
/** What the gateway adds to a path's regex (a query's tail) and to a search's (`^@(?:…)$`). */
const QUERY_TAIL = 12;
const SEARCH_ANCHOR = 6;

/**
 * The most a read use's rules may write into the cell's gateway config, in
 * characters of regex summed over its rules and over each pair of github.com
 * and api.github.com listeners its client's variants carry it in
 * ({@link readListeners}), its own names and the fence's together (AFK-10360).
 * Every client in a cell shares one ConfigMap of 1 MiB, and past it the
 * gateway stays on its last config for all of them (`configSize`,
 * `cell-agent/gateway.mts`, which warns from 768 KiB). So one use may take a
 * quarter of the warning's 768 KiB, leaving the rest to every other client's
 * listeners, the session leases that carry a use into a listener of their
 * own, and the routes' own JSON around each regex. A whole-owner use beside
 * 200 fenced repos of 40 letters is about 65,000 characters in each pair.
 */
export const READ_USE_LIMIT = 192 * 1024;

/** The longest regex an entry's rules carry, as the gateway writes it. */
export function longestRegex(entries: EgressEntry[]): number {
  let most = 0;
  for (const e of entries) for (const r of e.rules ?? []) most = Math.max(most, (r.path?.length ?? 0) + QUERY_TAIL, r.search === undefined ? 0 : r.search.length + SEARCH_ANCHOR);
  return most;
}

/** The characters of regex an entry's rules carry, once (AFK-10360). */
export function regexSize(entries: EgressEntry[]): number {
  let n = 0;
  for (const e of entries) for (const r of e.rules ?? []) n += (r.path?.length ?? 0) + (r.search?.length ?? 0);
  return n;
}

/**
 * How many pairs of github.com and api.github.com listeners a client's
 * variants carry its read uses in (AFK-10360): the gateway writes one listener
 * for each distinct entry, so one that every variant shares, and one more
 * for each product whose sessions meet a GitHub host through a source of
 * their own, its Reading CI on or its allow-list naming the host. A session's
 * lease is a listener of its own too, while it lasts, and
 * {@link READ_USE_LIMIT} leaves room for those.
 */
export function readListeners(productIds: string[], ciOn: ReadonlySet<string>, stored: Pick<EgressEntryRecord, "productId" | "host">[]): number {
  const github = new Set(stored.filter((e) => JOINED_HOSTS.has(`${e.host.toLowerCase()}:443`)).map((e) => e.productId));
  return 1 + productIds.filter((id) => ciOn.has(id) || github.has(id)).length;
}

/** What keeps a read use from rendering (AFK-10360): the fence, or its own names past {@link READ_USE_LIMIT}, and how many of them fit. */
export type ReadOverflow = { by: "fence" } | { by: "names"; fit: number };

/**
 * Where a read use would write more than {@link READ_USE_LIMIT} into the
 * cell's gateway config across `listeners`: its own names, read as a classic
 * token's, whose rules are the longest, with how many of them fit in order;
 * or, where they fit alone, the fence beside them. Null where it fits.
 */
export function readOverflow(s: Pick<ReadSource, "owner" | "origin" | "repos">, fenced: string[] = [], listeners = 1): ReadOverflow | null {
  const fits = (repos: string[] | "all", fence: string[]) => readFits(renderEntries({ ...s, repos, classic: true, git: "-", api: s.owner ? "-" : null }, fence), listeners);
  if (fits(s.repos, fenced)) return null;
  if (fits(s.repos, [])) return { by: "fence" };
  const repos = s.repos === "all" ? [] : s.repos;
  let fit = 0;
  while (fit < repos.length && fits(repos.slice(0, fit + 1), [])) fit++;
  return { by: "names", fit };
}

const readFits = (entries: EgressEntry[], listeners: number) => longestRegex(entries) <= READ_REGEX_LIMIT && regexSize(entries) * listeners <= READ_USE_LIMIT;

/**
 * A read use's entries, given the repos another client's products name under
 * its owner (`fenced`, by name) and the listeners its client's variants carry
 * it in; none where nothing is left to read, or where they would write more
 * than {@link READ_USE_LIMIT} into the cell's gateway config.
 */
export function readEntries(s: ReadSource, fenced: string[] = [], listeners = 1): EgressEntry[] {
  const out = renderEntries(s, fenced);
  return readFits(out, listeners) ? out : [];
}

function renderEntries(s: ReadSource, fenced: string[]): EgressEntry[] {
  if (s.owner === null) {
    if (s.repos === "all") return [];
    const paths = s.repos.filter((p) => !fenced.some((f) => f.toLowerCase() === p.toLowerCase()));
    if (!paths.length) return [];
    const u = new URL(s.origin);
    const port = u.port ? Number(u.port) : 443;
    return [{ host: u.hostname.toLowerCase(), ...(port !== 443 ? { port } : {}), mode: "inspect", rules: hostRules(s, paths) }];
  }
  if (!SAFE_NAME.test(s.owner)) return [];
  const repos: string[] | "all" = s.repos === "all" ? "all" : s.repos.filter((r) => SAFE_NAME.test(r) && !fenced.some((f) => f.toLowerCase() === r.toLowerCase()));
  if (repos !== "all" && !repos.length) return [];
  const fence = fenced.filter((f) => SAFE_NAME.test(f));
  const own = { ...s, owner: s.owner, repos };
  const out: EgressEntry[] = [{ host: GITHUB_HOST, mode: "inspect", rules: githubRules(own, fence) }];
  if (s.api) out.push({ host: GITHUB_API_HOST, mode: "inspect", rules: apiRules({ ...own, api: s.api }, fence) });
  return out;
}

/**
 * What the fence keeps from a read use of `clientId`'s (the plan's Decided 20,
 * as `fencedBy` in `push-route.ts` reads it): each repo another client's
 * product names under the owner or on the host, archived ones included; and on
 * GitHub the whole owner, where another client named it first and none of this
 * client's repos there holds a checkout added before theirs. Read from every
 * product as it stands, so a repo added, moved or archived moves it at the
 * next orders.
 */
export function readFence(clientId: string, s: Pick<ReadSource, "owner" | "origin">, products: Product[]): { whole: boolean; repos: string[] } {
  const reposOf = (ps: Product[]) => ps.flatMap((p) => [...p.repos, ...(p.archivedRepos ?? [])]);
  const theirs = reposOf(products.filter((p) => p.clientId !== clientId));
  if (s.owner === null) {
    let host = "";
    try {
      host = new URL(s.origin).hostname.toLowerCase();
    } catch {
      return { whole: true, repos: [] };
    }
    const paths = theirs.flatMap((r) => {
      const at = remoteOf(r.remoteUrl);
      return at && at.host === host ? [at.path] : [];
    });
    return { whole: false, repos: [...new Set(paths)] };
  }
  const owner = s.owner.toLowerCase();
  const under = theirs.filter((r) => githubRepoOf(r.remoteUrl)?.owner.toLowerCase() === owner);
  if (!under.length) return { whole: false, repos: [] };
  const repos = [...new Set(under.map((r) => githubRepoOf(r.remoteUrl)!.repo))];
  const first = Math.min(...under.map((r) => Date.parse(r.createdAt)));
  const ours = reposOf(products.filter((p) => p.clientId === clientId));
  const before = ours.some((r) => githubRepoOf(r.remoteUrl)?.owner.toLowerCase() === owner && r.cloned && Date.parse(r.createdAt) < first);
  return { whole: !before, repos };
}

// ---------------------------------------------------------------------------
// One entry per host.

const keyOf = (e: Pick<EgressEntry, "host" | "port">) => `${e.host.toLowerCase()}:${e.port ?? 443}`;

/** Hosts the orders join whatever names them, where the gateway takes keys by rule: every source's GitHub rules meet there. */
export const JOINED_HOSTS: ReadonlySet<string> = new Set([`${GITHUB_HOST}:443`, `${GITHUB_API_HOST}:443`]);

/** A rule matches only some of a host's requests, where it names a path, a query or a search. */
const specific = (r: EgressRule) => r.path !== undefined || !!Object.keys(r.query ?? {}).length || r.search !== undefined;

/**
 * Entries for one host and port, most specific source first, as one entry
 * whose rules carry each source's key on its own (AFK-9815): every source's
 * rules that name a path, in the sources' order, then the rules that name
 * none, in the same order. An entry's own key goes on each of its rules that
 * allows with something put in, and an entry with no rules is one rule that
 * allows everything with its key. Null where they can't be one: a tunnelled
 * one among them, a signing or certificate of an entry's own, or two upstream
 * CAs.
 */
export function joinEntries(entries: EgressEntry[]): EgressEntry | null {
  if (entries.length === 0) return null;
  if (entries.some((e) => e.mode !== "inspect" || e.sigv4 || e.codeartifact || e.clientCertificate || e.kiroSignIn)) return null;
  const cas = [...new Set(entries.flatMap((e) => (e.upstreamCa ? [e.upstreamCa] : [])))];
  if (cas.length > 1) return null;
  const ruled = entries.map((e) =>
    (e.rules?.length ? e.rules : [{ methods: [] }]).map((r): EgressRule => {
      const { inject: own, ...rest } = r;
      const inject = r.deny || r.bare ? undefined : own?.length ? own : e.inject?.length ? e.inject.map(({ header, credential }) => ({ header, credential })) : undefined;
      return inject ? { ...rest, inject } : rest;
    }),
  );
  const rules = [...ruled.flatMap((rs) => rs.filter(specific)), ...ruled.flatMap((rs) => rs.filter((r) => !specific(r)))];
  const upgrades = [...new Set(entries.flatMap((e) => e.upgrades ?? []))];
  const first = entries[0];
  return {
    host: first.host.toLowerCase(),
    ...(first.port && first.port !== 443 ? { port: first.port } : {}),
    mode: "inspect",
    rules,
    ...(cas.length ? { upstreamCa: cas[0] } : {}),
    ...(upgrades.length ? { upgrades } : {}),
  };
}

/**
 * A variant's entries with every source for a GitHub host, or for a host a
 * read use names, joined into one (AFK-9815). `entries` is in the variant's
 * order, where a later entry for a host stands in for an earlier one, so the
 * later the more specific: a session's own lease, then Reading CI's, then the
 * product's. The read use's rules come after those, and the base list's last.
 * A host with one source alone keeps its entry as it was.
 */
export function joinHosts(entries: EgressEntry[], base: EgressEntry[], read: EgressEntry[]): EgressEntry[] {
  const hosts = new Set([...JOINED_HOSTS, ...read.map(keyOf)]);
  const out: EgressEntry[] = [];
  const done = new Set<string>();
  const joinAt = (k: string): EgressEntry | null => {
    const sources = [...entries.filter((e) => keyOf(e) === k).reverse(), ...read.filter((e) => keyOf(e) === k), ...base.filter((e) => keyOf(e) === k && e.mode === "inspect")];
    if (sources.length < 2) return null;
    return joinEntries(sources);
  };
  for (const e of entries) {
    const k = keyOf(e);
    if (!hosts.has(k)) {
      out.push(e);
      continue;
    }
    if (done.has(k)) continue;
    done.add(k);
    const joined = joinAt(k);
    // Where they can't be joined, the variant's own stands for the host as it did, and the read use's goes.
    out.push(joined ?? entries.filter((x) => keyOf(x) === k).pop()!);
  }
  for (const r of read) {
    const k = keyOf(r);
    if (done.has(k)) continue;
    done.add(k);
    out.push(joinAt(k) ?? r);
  }
  return out;
}
