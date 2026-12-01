import { createHash } from "node:crypto";
import type { Product } from "../domain/products";
import { GIT_HOSTS_PATH, LOOPBACK_HOST, dropHosts, readHostsReady, remoteOf, scopeUrlOf, type GitHostSecret } from "../git-hosts";
import { log } from "../log";
import { outsideRequest } from "../request-note";
import { outsideCount } from "../store/connection";
import { outsideReads } from "../store/reads";
import { getUnclaimed, putMoved } from "../store/bound/connections";
import { listProducts } from "../store/bound/products";
import { getSetting, setSetting } from "../store/bound/settings";
import type { MovedConnection } from "../store/connections";
import { writeConnectionCredential } from "./credential";
import { syncExpiries } from "./connect";

/**
 * Another host's move (AFK-9811): each *Another host* entry, kept for the
 * whole installation until now, becomes a git connection of the client
 * whose products name its repos, with a `land` use for each product's
 * repos it names, so a repo that landed by the entry lands by the use.
 *
 * - An entry naming repos of more than one client becomes one connection
 *   per client, each with its own copy of the key at the client's path.
 * - The entry's paths no product names go in one land use serving every
 *   product of the client, so a product added later lands through it, as
 *   it did through the entry. Where the entry names two clients' repos,
 *   they go to neither, and the log line names them.
 * - An entry no product names becomes a connection of no client, with that
 *   one use, and waits at All clients under *No client's yet*.
 * - A deploy key's pinned host key moves with it, and a token keeps its user name.
 *
 * Each id is derived from the entry, so a second run, or two servers at
 * once, write nothing twice. Each entry moved is marked in {@link MARK},
 * and never moved again. It stays in afk's own secrets until a later build
 * runs, so a rollback still lands by it (AFK-9778's answer to AFK-9811):
 * {@link MOVED_BY} names the build that moved it, and the first run of any
 * other build deletes it (AFK-10067). An entry marked before builds were
 * named was moved by an earlier one. An entry whose connection still waits
 * under *No client's yet* stays until it is given.
 *
 * The move and its reader stay, since an installation may upgrade past the
 * release that brought them in one jump, and its entries must still move.
 */

/** The settings key listing the entries already moved. */
export const MARK = "git_hosts_moved";

/** The settings key naming, for each entry moved, the build that moved it (AFK-10067). */
export const MOVED_BY = "git_hosts_moved_by";

/** The build this server runs, as `/api/version` reads it: a dev server is always `dev`, so it deletes no entry it moved itself. */
export function thisBuild(): string {
  return process.env.NEXT_PUBLIC_AFK_VERSION ?? "unknown";
}

/** Where a key of no client's is kept until an Admin at All clients gives it to one. */
export const UNCLAIMED = "_unclaimed";

/** An id the move derives, in a uuid's form, so a run again names the same row. */
export function movedId(...parts: string[]): string {
  const h = createHash("sha256").update(`host-move:${parts.join(":")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const samePath = (a: string, b: string) => a.replace(/\.git$/, "").toLowerCase() === b.replace(/\.git$/, "").toLowerCase();

/** What the move makes of one entry, read against every product: the connections and their uses, and the paths it left to no client. */
export function planMove(entry: GitHostSecret, products: Product[]): { moved: MovedConnection[]; dropped: string[] } {
  const ssh = entry.credential.kind === "deploy-key";
  // Each product repo whose remote is on the entry's host at a path it names.
  const named: { product: Product; path: string; url: string; port: number | null; transport: string }[] = [];
  for (const product of products) {
    for (const repo of product.repos) {
      const r = remoteOf(repo.remoteUrl);
      if (!r || r.host !== entry.host) continue;
      const path = entry.repos.find((p) => samePath(p, r.path));
      const url = repo.remoteUrl ? scopeUrlOf(repo.remoteUrl) : null;
      if (path && url) named.push({ product, path, url, port: r.port, transport: r.transport });
    }
  }
  const clients = [...new Set(named.map((n) => n.product.clientId))];
  const leftover = entry.repos.filter((p) => !named.some((n) => samePath(n.path, p)));
  // The reach is the host as the repos' remotes reach it: its scheme and port, from a remote where one names it.
  const first = named.find((n) => (ssh ? n.transport === "ssh" : n.transport !== "ssh"));
  const scheme = ssh ? "ssh" : (first?.transport ?? "https");
  const host = entry.host.includes(":") ? `[${entry.host}]` : entry.host;
  const reach = `${scheme}://${host}${first?.port ? `:${first.port}` : ""}`;
  const credential = entry.credential;
  const connectionOf = (clientId: string | null): MovedConnection["connection"] => ({
    id: movedId(entry.id, clientId ?? UNCLAIMED),
    clientId,
    tool: "git",
    reach,
    name: null,
    identity: ssh ? { kind: "key", name: entry.host } : { kind: "unnamed", name: entry.host },
    // Written where the key goes, once the plan is taken.
    credentialRef: "",
    lapsesAt: null,
    hostKey: credential.kind === "deploy-key" ? entry.pin : null,
    // Only an Admin at All clients made entries, so one on this machine was a fixture.
    fixture: LOOPBACK_HOST.test(entry.host),
  });
  const leftoverUse = (clientId: string | null) =>
    leftover.length === 0 ? [] : [{ id: movedId(entry.id, clientId ?? UNCLAIMED, "*"), productId: null, purpose: "land" as const, scope: leftover.map((p) => `${reach}/${p}`).join(", ") }];
  if (clients.length === 0) return { moved: [{ connection: connectionOf(null), uses: leftoverUse(null) }], dropped: [] };
  const moved = clients.map((clientId) => {
    const mine = named.filter((n) => n.product.clientId === clientId);
    const productIds = [...new Set(mine.map((n) => n.product.id))];
    const uses = productIds.map((productId) => ({
      id: movedId(entry.id, clientId, productId),
      productId,
      purpose: "land" as const,
      scope: [...new Set(mine.filter((n) => n.product.id === productId).map((n) => n.url))].join(", "),
    }));
    return { connection: connectionOf(clientId), uses: clients.length === 1 ? [...uses, ...leftoverUse(clientId)] : uses };
  });
  return { moved, dropped: clients.length > 1 ? leftover : [] };
}

/** The credential as a connection keeps it: a token with its user name, or the deploy key. */
function credentialOf(entry: GitHostSecret): Record<string, string> {
  const c = entry.credential;
  return c.kind === "token" ? { user: c.user ?? "", token: c.token } : { privateKey: c.privateKey };
}

/**
 * Move every entry not yet moved, then delete each an earlier build moved.
 * Returns how many it moved.
 */
export async function moveHostEntries(file = GIT_HOSTS_PATH, build = thisBuild()): Promise<number> {
  const entries = await readHostsReady(file);
  if (entries.length === 0) return 0;
  const done = new Set<string>(parseMark(await getSetting(MARK)));
  const by = parseMovedBy(await getSetting(MOVED_BY));
  const todo = entries.filter((e) => !done.has(e.id));
  if (todo.length > 0) await moveEach(todo, done, by, build);
  await dropMoved(entries, done, by, build, file).catch((e) => log.warn("host-move", "Another host's moved entries weren't deleted yet", (e as Error).message));
  return todo.length;
}

async function moveEach(todo: GitHostSecret[], done: Set<string>, by: Record<string, string>, build: string): Promise<void> {
  const products = await listProducts();
  const touched = new Set<string>();
  for (const entry of todo) {
    const { moved, dropped } = planMove(entry, products);
    for (const m of moved) {
      m.connection.credentialRef = await writeConnectionCredential(m.connection.clientId ?? UNCLAIMED, m.connection.id, credentialOf(entry));
    }
    await putMoved(moved);
    for (const m of moved) if (m.connection.clientId) touched.add(m.connection.clientId);
    // The build first, so an entry is never marked without it, which would read as an earlier build's.
    by[entry.id] = build;
    await setSetting(MOVED_BY, JSON.stringify(by));
    done.add(entry.id);
    await setSetting(MARK, JSON.stringify([...done].sort()));
    const to = moved.map((m) => (m.connection.clientId ? `client ${m.connection.clientId}` : "no client yet")).join(", ");
    log.info(
      "host-move",
      `Another host entry ${entry.id} for ${entry.host} is now a git connection of ${to}, with ${moved.reduce((n, m) => n + m.uses.length, 0)} land uses` +
        (dropped.length ? `; it names ${dropped.join(", ")}, which no product names, and it names two clients' repos, so those paths went to neither` : ""),
    );
  }
  // The expiry register follows each client's connections.
  for (const clientId of touched) {
    await syncExpiries(clientId).catch((e) => log.warn("host-move", `the expiry register of client ${clientId} wasn't brought in step`, (e as Error).message));
  }
}

/** Delete each entry a build other than this one moved, but one whose connection no client has been given yet (AFK-10067). */
async function dropMoved(entries: GitHostSecret[], done: Set<string>, by: Record<string, string>, build: string, file: string): Promise<void> {
  const ids = new Set<string>();
  for (const e of entries) {
    if (!done.has(e.id) || by[e.id] === build) continue;
    if (await getUnclaimed(movedId(e.id, UNCLAIMED))) continue;
    ids.add(e.id);
  }
  if (ids.size === 0) return;
  const n = await dropHosts(ids, file);
  log.info("host-move", `deleted ${n} Another host entr${n === 1 ? "y" : "ies"} an earlier build moved: ${[...ids].sort().join(", ")}`);
}

function parseMovedBy(raw: string | null | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((kv): kv is [string, string] => typeof kv[1] === "string"));
  } catch {
    return {};
  }
}

function parseMark(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const g = globalThis as { __afkHostsMoved?: Promise<void> };

/**
 * The move, run once a process and waited on by every read of a route: a
 * repo's route is never read before its entry moved. A failed move (afk's
 * own secrets still sealed, say) is tried again at the next read, which
 * throws meanwhile.
 */
export function hostEntriesMoved(): Promise<void> {
  g.__afkHostsMoved ??= moveHostEntries().then(
    () => undefined,
    (e) => {
      g.__afkHostsMoved = undefined;
      throw e;
    },
  );
  return g.__afkHostsMoved;
}

/** Start the move off a request that won't wait on it (Verification standard 2.23): a page's look reads what is stored, and a move that can't run yet is logged and tried again. */
export function startHostMove(): void {
  // Through the request's, the count's and the read memo's stores (Verification standard 2.44): its statements and time are no look's.
  outsideReads(() =>
    outsideRequest(() =>
      outsideCount(() => void hostEntriesMoved().catch((e) => log.warn("host-move", "Another host's entries didn't move yet", (e as Error).message))),
    ),
  );
}

/** Forget that the move ran, so a test runs it again. */
export function resetHostMoveForTests(): void {
  g.__afkHostsMoved = undefined;
}
