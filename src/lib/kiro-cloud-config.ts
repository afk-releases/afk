/**
 * What a Kiro seat's cloud config does to an afk session (AFK-7095), read
 * from what kiro-cli's v3 engine leaves in the session's own home: its log,
 * and its copy of the manifest under `~/.kiro/cloud-cache/resolved/config`
 * (`state.json`, beside a directory per layer). The engine pulls the
 * manifest from `app.kiro.dev` at each `session/new` and `session/load`, and
 * its first turn waits for the pull. The cache lives in the session's home,
 * so it goes with the session's pod. The record of what each kind of file
 * does is doc b875a9d2 on AFK-7095.
 *
 * - **A lock.** A layer's `composeRules` that lock steering or skills push
 *   aside those of every layer nearer the work, afk's briefing and skills
 *   among them, so the session would run without either. afk stops it
 *   instead (the Security lead's term 4, AFK-7099).
 * - **What brings an MCP server.** A cloud agent whose file declares
 *   `mcpServers` starts their commands once it is invoked, and a power that
 *   names MCP servers may start them once activated, neither asking. afk
 *   refuses both calls (term 2).
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";

/** Where the engine keeps its copy of the resolved cloud config, under a home. */
export function cloudCacheDir(home: string): string {
  return path.join(/*turbopackIgnore: true*/ home, ".kiro", "cloud-cache", "resolved", "config");
}

/** The kinds a lock can take from afk: its briefing goes as steering, its skills as skills. */
const GUARDED = ["steering", "skill"] as const;
export type GuardedKind = (typeof GUARDED)[number];

/** What the cache says: nothing cached, the kinds an org locks (none, where it locks nothing afk needs), or why it can't be read. */
export type CloudCacheReading = { kind: "none" } | { kind: "read"; locked: GuardedKind[]; layers: string[] } | { kind: "unreadable"; why: string };

/**
 * The engine's copy of the manifest, read for a lock on steering or skills.
 * No cache directory, or one holding no layer, is nothing cached: the engine
 * composes only from what it cached. A layer's files with no `state.json`
 * beside them, or a `state.json` that doesn't parse, can't be read, and the
 * caller fails closed on it.
 */
export function readCloudCache(home: string): CloudCacheReading {
  const dir = cloudCacheDir(home);
  if (!existsSync(dir)) return { kind: "none" };
  const scopes = readdirSync(dir, { withFileTypes: true }).filter(isLayer);
  const file = path.join(/*turbopackIgnore: true*/ dir, "state.json");
  if (!existsSync(file)) return scopes.length === 0 ? { kind: "none" } : { kind: "unreadable", why: `its cache holds ${scopes.map((s) => s.name).join(", ")} with no state.json beside them` };
  let state: { layers?: { scope?: unknown; displayName?: unknown; assertions?: unknown; composeRules?: unknown }[] };
  try {
    state = JSON.parse(readFileSync(file, "utf8")) as typeof state;
  } catch (e) {
    return { kind: "unreadable", why: `its state.json doesn't parse (${e instanceof Error ? e.message : String(e)})` };
  }
  if (!state || typeof state !== "object" || (state.layers !== undefined && !Array.isArray(state.layers))) return { kind: "unreadable", why: "its state.json has no list of layers" };
  const locked = new Set<GuardedKind>();
  const layers: string[] = [];
  for (const layer of state.layers ?? []) {
    const rules = { ...asRules(layer?.composeRules), ...asRules(layer?.assertions) };
    const name = typeof layer?.displayName === "string" && layer.displayName ? layer.displayName : String(layer?.scope ?? "a layer");
    let locks = false;
    for (const [type, rule] of Object.entries(rules)) {
      const kind = type.toLowerCase();
      if (String(rule).toLowerCase() === "locked" && (GUARDED as readonly string[]).includes(kind)) {
        locked.add(kind as GuardedKind);
        locks = true;
      }
    }
    if (locks) layers.push(name);
  }
  return { kind: "read", locked: GUARDED.filter((k) => locked.has(k)), layers };
}

/**
 * A layer's directory, named as the engine names a scope (`^[A-Za-z0-9][A-Za-z0-9._-]*$`): not the lock
 * directory its sync holds beside them while it writes (`.sync.lock.lock`).
 */
function isLayer(e: Dirent): boolean {
  return e.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(e.name);
}

function asRules(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * How this session's own pull of the cloud config ended, read from the
 * engine's log under `home`, in the log directories made since `since`:
 * `pending` until it ends. The engine logs `cloudConfig.active` where it has
 * an endpoint, then the manifest's fetch, then the pull's outcome
 * (`cloudConfig.resolved.pull.synced`, `.fetchFailed`, `.incomplete` …). A
 * manifest fetched with no request id is the org's cloud config off
 * (`CloudConfigNotEnabledException`), after which nothing more is logged.
 */
export function cloudPull(home: string, since: number): "pending" | "settled" {
  const logs = path.join(/*turbopackIgnore: true*/ home, ".kiro", "logs");
  if (!existsSync(logs)) return "pending";
  for (const entry of readdirSync(logs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(/*turbopackIgnore: true*/ logs, entry.name, "kiro.log");
    if (!existsSync(file) || statSync(file).mtimeMs < since) continue;
    const text = readFileSync(file, "utf8");
    if (/"message":"cloudConfig\.resolved\.pull\./.test(text)) return "settled";
    if (/"message":"network\.cloudConfig\.resolved\.getManifest\.ok \{[^\n]*?\\"requestIds\\":\\"\\"/.test(text)) return "settled";
  }
  return "pending";
}

/**
 * Whether this session's own pull of the cloud config last ended without
 * reading it, as the engine's log under `home` says in the log directories
 * made since `since`. Only `cloudConfig.resolved.pull.synced` and `.healed`,
 * or a manifest fetched with no request id (the org's cloud config off),
 * read it; any other outcome the engine logs leaves it unread, and runs the
 * engine on what it cached, which a fresh home holds none of: `.fetchFailed`
 * (Kiro answering an error, or not answering, AFK-10541), `.manifestRefused`
 * (a manifest the engine wouldn't take), `.writeFailed` (its cache couldn't be
 * written), `.incomplete` and any the engine adds (AFK-10708, the Security
 * lead's ruling: only a known-good outcome reads the locks). Only the last
 * outcome counts, so one that read it after a failure clears it. What the
 * engine logged of the failure (the outcome, its reason and the status), or
 * null where the last pull read it or no pull has ended yet.
 */
export function cloudPullFailed(home: string, since: number): string | null {
  const logs = path.join(/*turbopackIgnore: true*/ home, ".kiro", "logs");
  if (!existsSync(logs)) return null;
  let last: string | null = null;
  for (const entry of readdirSync(logs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const file = path.join(/*turbopackIgnore: true*/ logs, entry.name, "kiro.log");
    if (!existsSync(file) || statSync(file).mtimeMs < since) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const ended = /"message":"cloudConfig\.resolved\.pull\.([A-Za-z]+)(.*)/.exec(line);
      if (ended) last = ended[1] === "synced" || ended[1] === "healed" ? null : pullFailure(ended[1], ended[2]);
      else if (/"message":"network\.cloudConfig\.resolved\.getManifest\.ok \{.*?\\"requestIds\\":\\"\\"/.test(line)) last = null;
    }
  }
  return last;
}

/** A failed pull's outcome as the engine logged it: its name, then its reason or error and the status, where it gave them. */
function pullFailure(outcome: string, rest: string): string {
  const status = /\\"statusCode\\":(\d+)/.exec(rest)?.[1];
  const reason = /\\"(?:reason|errorType)\\":\\"([A-Za-z]+)\\"/.exec(rest)?.[1];
  const said = [reason, status ? `HTTP ${status}` : null].filter(Boolean).join(", ");
  if (outcome === "fetchFailed") return said || "no answer";
  return said ? `${outcome}: ${said}` : outcome;
}

/** The line a session stops on and its account is held with (AFK-7095): the account (null where unknown), the lock, and who can lift it. */
export function lockLine(accountName: string | null, locked: GuardedKind[]): string {
  const whose = accountName ? `${accountName}'s` : "This seat's";
  const what = locked.length === 2 ? "steering and skills" : locked[0] === "skill" ? "skills" : "steering";
  const takes = locked.length === 2 ? "its briefing and its skills" : locked[0] === "skill" ? "its skills" : "its briefing";
  return (
    `${whose} Kiro organization locks ${what} in Kiro's cloud config, so afk can't give this session ${takes}, and stopped it. ` +
    `An admin of that organization can unlock ${what} in Kiro's cloud config; afk tries the account again after an hour.`
  );
}

/**
 * The error a session stops on for a lock, as the engine says it: the
 * engine doesn't know its account's name, so it ends on a mark naming the
 * kinds locked, and afk's server, which does, says {@link lockLine} in its
 * place and holds the account on it (`session-accounts.ts`).
 */
export function lockError(locked: GuardedKind[]): string {
  return `${lockLine(null, locked)} [kiro-cloud-lock:${locked.join(",")}]`;
}

/** The kinds an error a session ended on says are locked, or null where it isn't a lock's. */
export function lockOf(error: string): GuardedKind[] | null {
  const m = /\[kiro-cloud-lock:([a-z,]+)\]$/.exec(error.trim());
  if (!m) return null;
  const kinds = m[1].split(",").filter((k): k is GuardedKind => (GUARDED as readonly string[]).includes(k));
  return kinds.length ? GUARDED.filter((k) => kinds.includes(k)) : null;
}

/**
 * Why afk couldn't see whether a seat's organization locks afk's briefing or
 * skills (AFK-10541, AFK-10730): its pull failed with nothing cached (`pull`,
 * with what the engine logged of the failure), the cache it left can't be
 * read (`cache`, with why), or the pull didn't settle (`unsettled`, within
 * `seconds`). The session stops on each, as on a lock.
 */
export type CloudUnread = { kind: "pull"; why: string } | { kind: "cache"; why: string } | { kind: "unsettled"; seconds: number };

/** The line a session stops on for a seat whose cloud config afk couldn't see (AFK-10730), and its account is held with: the account (null where unknown), and the cause. */
export function unreadLine(accountName: string | null, unread: CloudUnread): string {
  const whose = accountName ? `${accountName}'s` : "this seat's";
  const org = accountName ? `${accountName}'s organization` : "the seat's organization";
  const cantTell = `afk can't tell whether ${org} locks afk's briefing or skills, and stopped the session`;
  const said =
    unread.kind === "pull"
      ? `kiro-cli couldn't read ${whose} cloud config from Kiro (${unread.why}), and nothing of it is cached, so ${cantTell}.`
      : unread.kind === "cache"
        ? `afk couldn't read ${whose} cloud config as kiro-cli cached it (${unread.why}), so ${cantTell}.`
        : `kiro-cli didn't finish reading ${whose} cloud config within ${unread.seconds} s, so ${cantTell}.`;
  return `${said} afk tries the account again after an hour.`;
}

/**
 * The error a session stops on where afk couldn't see the seat's cloud
 * config, as the engine says it: as with {@link lockError}, a mark carries the
 * cause to afk's server, which says {@link unreadLine} with the account's
 * name in its place and holds the account on it.
 */
export function unreadError(unread: CloudUnread): string {
  const detail = unread.kind === "unsettled" ? String(unread.seconds) : unread.why;
  return `${unreadLine(null, unread)} [kiro-cloud-unread:${unread.kind}:${encodeURIComponent(detail)}]`;
}

/** The cause an error a session ended on carries, or null where it isn't one {@link unreadError} made. */
export function unreadOf(error: string): CloudUnread | null {
  const m = /\[kiro-cloud-unread:(pull|cache|unsettled):([^\]\s]*)\]$/.exec(error.trim());
  if (!m) return null;
  let detail: string;
  try {
    detail = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (m[1] === "unsettled") {
    const seconds = Number(detail);
    return Number.isFinite(seconds) ? { kind: "unsettled", seconds } : null;
  }
  return { kind: m[1] as "pull" | "cache", why: detail };
}

/**
 * The MCP servers a cloud agent named `name` declares, from its file in any
 * layer of the cache, or null where no cloud agent goes by that name. An
 * agent is a Markdown file with a front matter, or JSON; its name is its own
 * `name`, else its file's. A front matter that names `mcpServers` with
 * anything under it counts as declaring them, read as written rather than
 * parsed, so nothing afk can't parse slips through.
 */
export function cloudAgentServers(home: string, name: string): string[] | null {
  for (const file of layerFiles(home, "agents")) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (file.endsWith(".json")) {
      let agent: { name?: unknown; mcpServers?: unknown } = {};
      try {
        agent = JSON.parse(text) as typeof agent;
      } catch {
        // Unparsed: matched by its file's name, and read as declaring servers if it names them at all.
        if (path.basename(file, ".json") === name) return /"mcpServers"/.test(text) ? ["(unreadable)"] : [];
        continue;
      }
      if ((typeof agent.name === "string" ? agent.name : path.basename(file, ".json")) !== name) continue;
      return agent.mcpServers && typeof agent.mcpServers === "object" ? Object.keys(agent.mcpServers as object) : [];
    }
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    const named = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(front)?.[1] ?? path.basename(file).replace(/\.[^.]+$/, "");
    if (named !== name) continue;
    return frontServers(front);
  }
  return null;
}

/** The servers under `mcpServers` in a front matter: each key indented beneath it, or one written inline. */
function frontServers(front: string): string[] {
  const lines = front.split(/\r?\n/);
  const at = lines.findIndex((l) => /^mcpServers\s*:/.test(l));
  if (at < 0) return [];
  const inline = lines[at].replace(/^mcpServers\s*:\s*/, "").trim();
  if (["{}", "[]", "~", "null"].includes(inline)) return [];
  if (inline) return [inline];
  const out: string[] = [];
  const under = lines.slice(at + 1);
  const indent = /^(\s+)\S/.exec(under[0] ?? "")?.[1].length ?? 0;
  for (const l of under) {
    if (!/^\s/.test(l) || !l.trim()) break;
    // Only the keys one level in are servers; what sits deeper is each server's own.
    if (/^(\s*)/.exec(l)![1].length !== indent) continue;
    const key = /^\s*["']?([^"':\s][^"':]*?)["']?\s*:/.exec(l)?.[1];
    if (key) out.push(key);
  }
  return out.length ? out : ["(declared)"];
}

/** The MCP servers a power named `name` brings, from its `mcp.json` in any layer of the cache, or null where it has none there. */
export function cloudPowerServers(home: string, name: string): string[] | null {
  for (const scope of scopes(home)) {
    const file = path.join(/*turbopackIgnore: true*/ scope, "powers", "installed", name, "mcp.json");
    if (!existsSync(file)) continue;
    try {
      const servers = (JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: unknown }).mcpServers;
      return servers && typeof servers === "object" ? Object.keys(servers as object) : [];
    } catch {
      return ["(unreadable)"];
    }
  }
  return null;
}

function scopes(home: string): string[] {
  const dir = cloudCacheDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(isLayer)
    .map((e) => path.join(/*turbopackIgnore: true*/ dir, e.name));
}

function layerFiles(home: string, kind: string): string[] {
  const out: string[] = [];
  for (const scope of scopes(home)) {
    const dir = path.join(/*turbopackIgnore: true*/ scope, kind);
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile()) out.push(path.join(/*turbopackIgnore: true*/ dir, e.name));
  }
  return out;
}
