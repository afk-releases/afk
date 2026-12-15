import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { getCell } from "../store/bound/cells";
import { listDeliveryChains } from "../store/bound/chains";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { listEnvironments } from "../store/bound/environments";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import { log } from "../log";
import { readFields, type Fields } from "../wire-read";
import type { EnvRoomNamespace, EnvRoomRequests, EnvRoomResult, RoomResources } from "../cells/types";
import { askCell } from "../cells/ask";
import { declaredEnvironment } from "./declared";
import { placeOfClientNow } from "./place";
import { isCopy } from "./spec";
import { callAheadOf, heldFor, joinLine, leaveLine, placeWords } from "./room-line";
import { NO_RESOURCES, addResources, fitsIn, resourceWords, scaleResources, shortOf, subtractResources } from "./room-resources";

/**
 * Room on a cell's environments pool (AFK-4379). A pinned copy or a Do's own
 * environment deploys there only where its disks fit, since the scheduler
 * gives a node only as many disks as its CSINode says and the pool is small:
 * one E4ps_v6 attaches 12. Integration's afk-hub pod is recreated on every
 * redeploy, so a copy that took its slot held integration's board up.
 *
 * - **Room** is each node's attach limit times the pool's most nodes
 *   (`environments.most` in the cell's chart), never only the nodes up now:
 *   a refused copy leaves no Pending pod, so the autoscaler would never add
 *   one. A cell whose chart names no most, or whose agent can't say, is not
 *   checked, and the log says why.
 * - **What holds it** is every disk claim in each environment namespace,
 *   whatever its phase, and any disk on the pool's nodes no claim names
 *   (another cell's). Every environment but a copy and a Do's own is
 *   reserved: its claims, and room for the sessions its own slim cell may
 *   start (`cell.sessionBudget` in its chart's values), so integration always
 *   finds its slot.
 * - **A copy's or a Do's environment's need** is its product's integration's
 *   claims, since it deploys integration's values. One still deploying
 *   counts at that need until its own claims show, and the check and the
 *   row's claim run under one lock a cell, so two asks at once never both
 *   take the last room (Verification standard 2.6).
 * - **By request** (AFK-8179). Where the cell's agent reads the pool's
 *   nodes and pods, and the product's chart says what one of its throwaway
 *   environments asks (`throwaway.room`), a copy holds no disk and is judged
 *   instead by CPU, memory and node-local disk, as the scheduler places it:
 *   room is the least node's allocatable times the pool's most nodes, less
 *   `DISK_MARGIN_BYTES` a node for images and logs; held is every
 *   environment's pods' requests, a reserved one's sessions on top, the pods
 *   of others on its nodes, and one journey replay held back where the cell
 *   runs replays there, so a replay never waits behind copies; a replay or
 *   staging round already running fills that room rather than adding to it
 *   (AFK-9160).
 * - **Waiting.** An ask with no room waits for it in the cell's line
 *   (AFK-5080, `room-line.ts`), let in only once the room fits its need and
 *   every need ahead of it, saying so in the log under `pool-room` with who
 *   asked, the need, the room and what held it, each holder with how long
 *   it has held its place; past its wait it is refused, naming the same and
 *   its place in line, which it keeps for a while.
 */

const ROOM_MS = 60_000;
const POLL_MS = 15_000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENV = /^(integration|demo|do-[a-z0-9-]{1,40})$/;
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const positive = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 10_000 ? Math.floor(v) : null);

const RESOURCES = { cpuMillis: count, memoryBytes: count, diskBytes: count } satisfies Fields<RoomResources>;
const resources = (v: unknown): RoomResources | undefined => (v && typeof v === "object" ? { ...NO_RESOURCES, ...readFields(RESOURCES, v) } : undefined);

const ROOM_NAMESPACE = {
  product: (v) => (typeof v === "string" && SLUG.test(v) ? v : ""),
  env: (v) => (typeof v === "string" && ENV.test(v) ? v : ""),
  claims: count,
  requests: resources,
  createdAt: (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : undefined),
} satisfies Fields<EnvRoomNamespace>;

const REQUESTS = {
  node: (v) => resources(v) ?? null,
  others: (v) => resources(v) ?? NO_RESOURCES,
  replays: (v) => v === true,
  replaying: resources,
} satisfies Fields<EnvRoomRequests>;

const ROOM = {
  perNode: positive,
  most: positive,
  nodes: count,
  foreign: count,
  namespaces: (v) =>
    // Every namespace the answer names: the answer's own size bounds them, so a cut only read the room freer than it is (AFK-8997).
    (Array.isArray(v) ? v : [])
      .map((n) => readFields(ROOM_NAMESPACE, n))
      .filter((n) => n.product && n.env)
      .map(({ requests, createdAt, ...n }) => ({ ...n, ...(requests ? { requests } : {}), ...(createdAt ? { createdAt } : {}) })),
  requests: (v) => (v && typeof v === "object" ? (readFields(REQUESTS, v) as EnvRoomRequests) : undefined),
} satisfies Fields<EnvRoomResult>;

/** A `pool-room` answer, read through its table (AFK-2014). */
export function readEnvRoom(v: unknown): EnvRoomResult {
  const r = readFields(ROOM, v);
  return {
    perNode: r.perNode ?? null,
    most: r.most ?? null,
    nodes: r.nodes ?? 0,
    foreign: r.foreign ?? 0,
    namespaces: (r.namespaces ?? []) as EnvRoomNamespace[],
    ...(r.requests ? { requests: r.requests } : {}),
  };
}

/** The node-local disk kept back on each node of the pool for its images and logs (AFK-8179), which no request counts. */
export const DISK_MARGIN_BYTES = 15e9;



/** The sessions an environment's own slim cell may start, each a disk: `cell.sessionBudget` in its chart's values, as it deploys them. */
export async function sessionReserveOf(product: Pick<Product, "repos">, env: string): Promise<number> {
  const d = await declaredEnvironment(product);
  if (d?.spec?.kind !== "cluster") return 0;
  const spec = d.spec;
  const deploy = spec.deploy;
  if (deploy.kind !== "chart") return 0;
  const repo = deploy.repo ? product.repos.find((r) => r.name === deploy.repo) : d.repo;
  if (!repo) return 0;
  const over = spec.overrides[env as keyof typeof spec.overrides] as { values: string[]; set: Record<string, string> } | undefined;
  let budget: unknown;
  for (const file of [path.join(/*turbopackIgnore: true*/ deploy.path, "values.yaml"), ...deploy.values, ...(over?.values ?? [])]) {
    try {
      const v = (parseYaml(await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo.localPath, file), "utf8")) as { cell?: { sessionBudget?: unknown } } | null)?.cell?.sessionBudget;
      if (v !== undefined) budget = v;
    } catch {
      // A values file it can't read says nothing.
    }
  }
  for (const set of [deploy.set, over?.set ?? {}]) if (set["cell.sessionBudget"] !== undefined) budget = set["cell.sessionBudget"];
  const n = Number(budget);
  // The chart value as the cell deploys it, uncapped: a cap here read the room freer than the cell's sessions take (AFK-8997).
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The merged value at `at` in a cluster environment's chart values, as it deploys them for `env`, or undefined. */
async function chartValue(product: Pick<Product, "repos">, env: string, at: string[]): Promise<unknown> {
  const d = await declaredEnvironment(product);
  if (d?.spec?.kind !== "cluster") return undefined;
  const spec = d.spec;
  const deploy = spec.deploy;
  if (deploy.kind !== "chart") return undefined;
  const repo = deploy.repo ? product.repos.find((r) => r.name === deploy.repo) : d.repo;
  if (!repo) return undefined;
  const over = spec.overrides[env as keyof typeof spec.overrides] as { values: string[]; set: Record<string, string> } | undefined;
  let found: unknown;
  for (const file of [path.join(/*turbopackIgnore: true*/ deploy.path, "values.yaml"), ...deploy.values, ...(over?.values ?? [])]) {
    try {
      let v: unknown = parseYaml(await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo.localPath, file), "utf8"));
      for (const k of at) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
      if (v !== undefined) found = v;
    } catch {
      // A values file it can't read says nothing.
    }
  }
  for (const set of [deploy.set, over?.set ?? {}]) if (set[at.join(".")] !== undefined) found = set[at.join(".")];
  return found;
}

const cpuOf = (q: unknown) => {
  const m = /^(\d+(?:\.\d+)?)(m)?$/.exec(String(q ?? "").trim());
  return m ? Math.round(Number(m[1]) * (m[2] ? 1 : 1000)) : null;
};
const bytesOfQ = (q: unknown) => {
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(q ?? "").trim());
  const unit = m ? ({ Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1e3, M: 1e6, G: 1e9, T: 1e12 } as Record<string, number>)[m[2] ?? ""] ?? 1 : 0;
  return m ? Math.round(Number(m[1]) * unit) : null;
};

/**
 * What one of the product's throwaway environments (a pinned copy or a Do's
 * own) asks of the pool's nodes by request (AFK-8179): `throwaway.room` in
 * its chart's values, `{ cpu, memory, disk }`. Null where the chart names
 * none, when its copies are judged by their disks alone, as before.
 */
export async function throwawayRoomOf(product: Pick<Product, "repos">): Promise<RoomResources | null> {
  const v = (await chartValue(product, "integration", ["throwaway", "room"])) as { cpu?: unknown; memory?: unknown; disk?: unknown } | undefined;
  const cpuMillis = cpuOf(v?.cpu);
  const memoryBytes = bytesOfQ(v?.memory);
  const diskBytes = bytesOfQ(v?.disk);
  return cpuMillis === null || memoryBytes === null || diskBytes === null ? null : { cpuMillis, memoryBytes, diskBytes };
}

/** What one session of an environment's own slim cell asks (AFK-8179): the largest Do in `cell.sessionSizes`, for a reserved environment's sessions. */
export async function sessionRequestOf(product: Pick<Product, "repos">, env: string): Promise<RoomResources> {
  const sizes = await chartValue(product, env, ["cell", "sessionSizes"]);
  let out = NO_RESOURCES;
  for (const s of Object.values(sizes && typeof sizes === "object" ? (sizes as Record<string, { do?: { cpuRequestMillis?: unknown; memoryBytes?: unknown } }>) : {})) {
    const cpu = Number(s?.do?.cpuRequestMillis);
    const mem = Number(s?.do?.memoryBytes);
    out = { cpuMillis: Math.max(out.cpuMillis, Number.isFinite(cpu) ? cpu : 0), memoryBytes: Math.max(out.memoryBytes, Number.isFinite(mem) ? mem : 0), diskBytes: 0 };
  }
  return out;
}

/** What one environment holds of the room, as the refusal names it. */
export interface RoomHeld {
  what: string;
  disks: number;
}

export interface RoomJudged {
  room: number;
  need: number;
  free: number;
  held: RoomHeld[];
  /** The same by request (AFK-8179), where the cell reads its requests and the product names a throwaway's. */
  requests?: RequestsJudged;
}

/** What one environment, or the rest, holds of the room by request. */
export interface RequestsHeld {
  what: string;
  holds: RoomResources;
}

export interface RequestsJudged {
  /** The least node's, as the words give it. */
  node: RoomResources;
  room: RoomResources;
  need: RoomResources;
  free: RoomResources;
  held: RequestsHeld[];
}

/** What the judgement by request reads beside the disks: the product's throwaway need, and each product's reserved sessions and replay. */
export interface RequestsInput {
  need: RoomResources;
  needOf: (slug: string) => RoomResources | null;
  /** What a reserved environment's own slim cell's sessions may ask together, beside its pods. */
  sessionsOf: (slug: string, env: string) => RoomResources;
  replay: RoomResources | null;
}

/** An environment row of a product the cell serves, as the judgement reads it. */
export interface RoomRow {
  product: Pick<Product, "slug" | "name">;
  row: Pick<ProductEnvironment, "name" | "state" | "holder"> & Partial<Pick<ProductEnvironment, "createdAt" | "startedAt">>;
}

/**
 * The room left for `need` disks, from the cell's answer, the hub's rows of
 * the products it serves (each copy or Do's environment still deploying
 * counts at `needOf` its product until its claims show), and each reserved
 * environment's sessions. A holder is named with how long it has held its
 * place, as of `now`.
 */
export function judgeRoom(
  answer: EnvRoomResult & { perNode: number; most: number },
  rows: RoomRow[],
  need: number,
  needOf: (slug: string) => number,
  reserveOf: (slug: string, env: string) => number,
  now: number = Date.now(),
  byRequest: RequestsInput | null = null,
): RoomJudged {
  const room = answer.perNode * answer.most;
  const held: RoomHeld[] = [];
  const seen = new Set<string>();
  for (const ns of answer.namespaces) {
    seen.add(`${ns.product}/${ns.env}`);
    const reserved = !ns.env.startsWith("do-");
    const row = rows.find((r) => r.product.slug === ns.product && r.row.name === ns.env);
    const deploying = !reserved && row?.row.state === "deploying";
    const disks = reserved ? ns.claims + reserveOf(ns.product, ns.env) : deploying ? Math.max(ns.claims, needOf(ns.product)) : ns.claims;
    if (disks > 0) held.push({ what: describe(ns.product, ns.env, row, now), disks });
  }
  // A copy or a Do's environment admitted but not yet in the cell's answer holds its need from its row.
  for (const r of rows) {
    if (!r.row.name.startsWith("do-") || seen.has(`${r.product.slug}/${r.row.name}`) || r.row.state === "failed" || r.row.state === "stopped") continue;
    const disks = needOf(r.product.slug);
    if (disks > 0) held.push({ what: describe(r.product.slug, r.row.name, r, now), disks });
  }
  if (answer.foreign > 0) held.push({ what: "another cell's environments on the same pool", disks: answer.foreign });
  const used = held.reduce((n, h) => n + h.disks, 0);
  const requests = answer.requests?.node && byRequest ? judgeRequests({ ...answer, requests: { ...answer.requests, node: answer.requests.node } }, rows, byRequest, now) : undefined;
  return { room, need, free: room - used, held, ...(requests ? { requests } : {}) };
}

/**
 * The room by request (AFK-8179): the least node's allocatable times the
 * pool's most nodes, less `DISK_MARGIN_BYTES` of disk a node; held by each
 * environment's pods' requests (a reserved one's with its sessions on top,
 * a copy still deploying at least at its need, one admitted but not yet in
 * the answer at its need), the pods of others on its nodes, and one replay
 * held back where the cell runs replays on this pool, less what replays
 * and staging rounds already running there hold (AFK-9160).
 */
export function judgeRequests(
  answer: EnvRoomResult & { most: number; requests: EnvRoomRequests & { node: RoomResources } },
  rows: RoomRow[],
  input: RequestsInput,
  now: number,
): RequestsJudged {
  const { node, others, replays, replaying } = answer.requests;
  const room = { ...scaleResources(node, answer.most), diskBytes: Math.max(node.diskBytes - DISK_MARGIN_BYTES, 0) * answer.most };
  const held: RequestsHeld[] = [];
  const seen = new Set<string>();
  for (const ns of answer.namespaces) {
    seen.add(`${ns.product}/${ns.env}`);
    const own = ns.requests ?? NO_RESOURCES;
    const reserved = !ns.env.startsWith("do-");
    const row = rows.find((r) => r.product.slug === ns.product && r.row.name === ns.env);
    const need = input.needOf(ns.product);
    const holds = reserved
      ? addResources(own, input.sessionsOf(ns.product, ns.env))
      : row?.row.state === "deploying" && need
        ? { cpuMillis: Math.max(own.cpuMillis, need.cpuMillis), memoryBytes: Math.max(own.memoryBytes, need.memoryBytes), diskBytes: Math.max(own.diskBytes, need.diskBytes) }
        : own;
    if (holds.cpuMillis + holds.memoryBytes + holds.diskBytes > 0) held.push({ what: describe(ns.product, ns.env, row, now), holds });
  }
  for (const r of rows) {
    if (!r.row.name.startsWith("do-") || seen.has(`${r.product.slug}/${r.row.name}`) || r.row.state === "failed" || r.row.state === "stopped") continue;
    const need = input.needOf(r.product.slug);
    if (need) held.push({ what: describe(r.product.slug, r.row.name, r, now), holds: need });
  }
  if (others.cpuMillis + others.memoryBytes + others.diskBytes > 0) held.push({ what: "the system's pods and journey replays on its nodes", holds: others });
  // What replays already running hold, counted in the others, fills the room held back for one (AFK-9160).
  if (replays && input.replay) {
    const running = replaying ?? NO_RESOURCES;
    const holds = { cpuMillis: Math.max(input.replay.cpuMillis - running.cpuMillis, 0), memoryBytes: Math.max(input.replay.memoryBytes - running.memoryBytes, 0), diskBytes: Math.max(input.replay.diskBytes - running.diskBytes, 0) };
    const what = running.cpuMillis + running.memoryBytes + running.diskBytes > 0 ? "one journey replay held back, less what replays running hold" : "one journey replay held back";
    if (holds.cpuMillis + holds.memoryBytes + holds.diskBytes > 0) held.push({ what, holds });
  }
  const used = held.map((h) => h.holds).reduce(addResources, NO_RESOURCES);
  return { node, room, need: input.need, free: subtractResources(room, used), held };
}

function describe(slug: string, env: string, row: RoomRow | undefined, now: number): string {
  const name = row?.product.name ?? slug;
  const held = row ? heldFor(row.row, now) : null;
  const by = [row?.row.holder ? `held by ${row.row.holder}` : null, held ? `for ${held}` : null].filter(Boolean).join(" ");
  if (isCopy(env)) return `${env} of ${name}${by ? ` (${by})` : ""}`;
  if (env.startsWith("do-")) return `${env}, a Do's own environment of ${name}${held ? ` (for ${held})` : ""}`;
  return `${name}'s ${env}`;
}

/** A refusal's or a wait's words by request (AFK-8179): what is short, the room, and what holds it. */
export function requestsWords(cellName: string, r: RequestsJudged, most: number, ahead: RoomResources = NO_RESOURCES): string {
  const short = shortOf(r.free, addResources(r.need, ahead));
  const first = short[0] ?? "cpuMillis";
  const holders = [...r.held].sort((a, b) => b.holds[first] - a.holds[first]).map((h) => `${h.what} ${resourceWords(h.holds, short)}`).join(", ");
  const free = { cpuMillis: Math.max(r.free.cpuMillis, 0), memoryBytes: Math.max(r.free.memoryBytes, 0), diskBytes: Math.max(r.free.diskBytes, 0) };
  return `the environments pool in ${cellName} has no room: this needs ${resourceWords(r.need, short)}, and ${resourceWords(free, short)} of its ${resourceWords(r.room, short)} are free (${resourceWords(r.node, short)} a node${short.includes("diskBytes") ? `, less ${DISK_MARGIN_BYTES / 1e9} GB of disk for images and logs` : ""}, ${most} nodes at most). Held by ${holders || "nothing afk counts"}`;
}

/** A refusal's or a wait's words: the need, the room and what holds it. */
export function roomWords(cellName: string, j: RoomJudged, perNode: number, most: number): string {
  const holders = [...j.held].sort((a, b) => b.disks - a.disks).map((h) => `${h.what} ${h.disks}`).join(", ");
  return `the environments pool in ${cellName} has no room: this needs ${j.need} disks and ${Math.max(j.free, 0)} of its ${j.room} are free (${perNode} a node, ${most} nodes at most). Held by ${holders || "nothing afk counts"}`;
}

const g = globalThis as unknown as { __afkPoolRoomLocks?: Map<string, Promise<unknown>> };
const locks = (g.__afkPoolRoomLocks ??= new Map());

/** Run `fn` alone among the cell's room checks: each waits for the one before. */
export async function underPoolLock<T>(cellId: string, fn: () => Promise<T>): Promise<T> {
  const before = locks.get(cellId) ?? Promise.resolve();
  const turn = before.catch(() => {}).then(fn);
  const settled = turn.catch(() => {});
  locks.set(cellId, settled);
  try {
    return await turn;
  } finally {
    if (locks.get(cellId) === settled) locks.delete(cellId);
  }
}

/** How the room check reaches the cell and the hub's rows: swapped in a test. */
export interface RoomReach {
  ask: (cellId: string) => Promise<unknown>;
  rows: (cellId: string) => Promise<RoomRow[]>;
  products: (cellId: string) => Promise<Product[]>;
  cellName: (cellId: string) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** What one of the product's throwaway environments asks by request, from its chart (AFK-8179). */
  throwawayRoom: (product: Product) => Promise<RoomResources | null>;
  /** What the sessions of the product's environment's own slim cell may ask together, from its chart (AFK-8179). */
  sessionsRequest: (product: Product, env: string) => Promise<RoomResources>;
  /** What one of the product's journey replays asks where its replays run (AFK-8179, AFK-8390). */
  replayNeed: (product: Product) => Promise<RoomResources | null>;
}

const realReach: RoomReach = {
  ask: async (cellId) => {
    return askCell(cellId, { action: "pool-room", args: {} }, ROOM_MS);
  },
  products: async (cellId) => {
    const out: Product[] = [];
    for (const p of await listProducts("active")) {
      const place = await placeOfClientNow(p.clientId);
      if (place.kind === "cell" && place.cellId === cellId) out.push(p);
    }
    return out;
  },
  rows: async (cellId) => {
    const out: RoomRow[] = [];
    for (const p of await realReach.products(cellId)) for (const row of await listEnvironments(p.id)) out.push({ product: p, row });
    return out;
  },
  cellName: async (cellId) => (await getCell(cellId))?.name ?? cellId,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  throwawayRoom: (product) => throwawayRoomOf(product),
  sessionsRequest: async (product, env) => scaleResources(await sessionRequestOf(product, env), await sessionReserveOf(product, env)),
  replayNeed: async (product) => {
    const { replayNeedOf, replayPlacesOf } = await import("./replay-room");
    const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
    return replayNeedOf(product, replayPlacesOf(chains, targets));
  },
};

/** The pool's room as a check reads it now, `env` left out of what holds it; or why the cell can't be judged. */
async function readRoom(
  cellId: string,
  product: Product,
  env: string | null,
  reach: RoomReach,
): Promise<{ unchecked: string } | { need: number; judged: RoomJudged; perNode: number; most: number }> {
  let answer: EnvRoomResult;
  try {
    answer = readEnvRoom(await reach.ask(cellId));
  } catch (e) {
    return { unchecked: `the cell couldn't say its environments pool's room: ${(e as Error).message}` };
  }
  const { perNode, most } = answer;
  if (perNode === null) return { unchecked: "the cell reads no disk limit on its environments pool" };
  if (most === null) return { unchecked: "the cell names no most nodes for its environments pool (environments.most)" };
  const products = await reach.products(cellId);
  const needOf = (slug: string) => answer.namespaces.find((n) => n.product === slug && n.env === "integration")?.claims ?? 0;
  // Each chart's values are read here, awaited (AFK-14206), so judgeRoom and judgeRequests stay pure and sync.
  const reservedNamespaces = answer.namespaces.filter((n) => !n.env.startsWith("do-"));
  const productOf = (slug: string) => products.find((x) => x.slug === slug);
  const perNamespace = <T>(read: (p: Product, e: string) => Promise<T>, none: T) =>
    Promise.all(reservedNamespaces.map(async (n) => {
      const p = productOf(n.product);
      return [`${n.product}/${n.env}`, p ? await read(p, n.env) : none] as const;
    })).then((pairs) => new Map<string, T>(pairs));
  const reserves = await perNamespace(sessionReserveOf, 0);
  const reserveOf = (slug: string, e: string) => reserves.get(`${slug}/${e}`) ?? 0;
  const rows = (await reach.rows(cellId)).filter((r) => !(r.product.slug === product.slug && r.row.name === env));
  // A throwaway environment its chart sizes by request holds no disk, where the cell reads requests (AFK-8179).
  const throwaway = answer.requests?.node ? await reach.throwawayRoom(product) : null;
  const throwaways = throwaway ? new Map(await Promise.all(products.map(async (p) => [p.slug, await reach.throwawayRoom(p)] as const))) : null;
  const sessions = throwaway ? await perNamespace(reach.sessionsRequest, NO_RESOURCES) : null;
  const byRequest: RequestsInput | null = throwaway
    ? {
        need: throwaway,
        needOf: (slug) => throwaways?.get(slug) ?? null,
        sessionsOf: (slug, e) => sessions?.get(`${slug}/${e}`) ?? NO_RESOURCES,
        replay: (await Promise.all(products.map((p) => reach.replayNeed(p)))).reduce<RoomResources | null>((most, r) => (r && (!most || r.cpuMillis > most.cpuMillis) ? r : most), null),
      }
    : null;
  // Another product's copy that holds no disk needs none either.
  const disksOf = (slug: string) => (byRequest?.needOf(slug) ? 0 : needOf(slug));
  const need = disksOf(product.slug);
  return { need, judged: judgeRoom({ ...answer, perNode, most }, rows, need, disksOf, reserveOf, reach.now(), byRequest), perNode, most };
}

/**
 * Whether a cell's environments pool has room now for `need` disks and,
 * where it is judged by request, `local` (AFK-8179), each with what waits
 * ahead, for a parked Do's turn (AFK-5080, `room-wait.ts`); null where the
 * cell can't be judged, which admits a copy unchecked.
 */
export async function poolFitsNow(
  cellId: string,
  product: Product,
  need: number,
  local: RoomResources | null,
  ahead: { need: number; local: RoomResources },
  reach: RoomReach = realReach,
): Promise<boolean | null> {
  const read = await underPoolLock(cellId, () => readRoom(cellId, product, null, reach));
  if ("unchecked" in read) return null;
  const r = read.judged.requests;
  const requestsFit = !r || fitsIn(r.free, addResources(local ?? r.need, ahead.local));
  return (need === 0 || read.judged.free >= need + ahead.need) && requestsFit;
}

/**
 * Deploy with `start` once a cell's environments pool has room for
 * `product`'s copy or Do's environment `env`, asked by `who`, waiting up to
 * `waitMs` for it in the cell's line: let in only where the room fits its
 * need and every need standing ahead of it (`callAheadOf`, AFK-10768). The
 * check and `start`, which writes the row, run under the cell's lock; past the wait it throws, naming what holds
 * the room and its place in line, which `who` keeps for a while. A cell it
 * can't judge (an agent from before, a chart naming no most) starts it
 * unchecked.
 */
export async function withPoolRoom<T>(
  cellId: string,
  product: Product,
  env: string,
  who: string,
  waitMs: number,
  start: () => Promise<T>,
  reach: RoomReach = realReach,
): Promise<T> {
  const since = reach.now();
  let waited = false;
  let inLine = false;
  const stop = (admitted: boolean) => {
    if (inLine) leaveLine(cellId, who, admitted, reach.now());
    inLine = false;
  };
  try {
    for (;;) {
      const outcome = await underPoolLock(cellId, async (): Promise<{ started: T } | { why: string; ahead: number }> => {
        const read = await readRoom(cellId, product, env, reach);
        if ("unchecked" in read) {
          log.warn("pool-room", `${who}: ${product.slug} ${env} deploys unchecked, since ${read.unchecked}`);
          stop(true);
          return { started: await start() };
        }
        const { need, judged, perNode, most } = read;
        const byRequest = judged.requests;
        if (!inLine) {
          joinLine(cellId, who, need, reach.now(), byRequest?.need);
          inLine = true;
        }
        const ahead = callAheadOf(cellId, who, reach.now());
        const disksFit = need === 0 || judged.free >= need + ahead.need;
        const requestsFit = !byRequest || fitsIn(byRequest.free, addResources(byRequest.need, ahead.local));
        if (disksFit && requestsFit) {
          const had = byRequest ? `${resourceWords(byRequest.need)}, ${resourceWords(byRequest.free)} free` : `need ${need}, ${judged.free} of ${judged.room} free`;
          if (waited) log.info("pool-room", `${who}: ${product.slug} ${env} admitted after ${Math.round((reach.now() - since) / 1000)} s waiting for room (${had})`);
          stop(true);
          return { started: await start() };
        }
        const cell = await reach.cellName(cellId);
        if (!disksFit) {
          const queued = ahead.places > 0 ? `. ${ahead.places} ${ahead.places === 1 ? "ask waits" : "asks wait"} ahead of this one for ${ahead.need} disks` : "";
          return { why: `${roomWords(cell, judged, perNode, most)}${queued}`, ahead: ahead.places };
        }
        const queued = ahead.places > 0 ? `. ${ahead.places} ${ahead.places === 1 ? "ask waits" : "asks wait"} ahead of this one for ${resourceWords(ahead.local, shortOf(byRequest!.free, addResources(byRequest!.need, ahead.local)))}` : "";
        return { why: `${requestsWords(cell, byRequest!, most, ahead.local)}${queued}`, ahead: ahead.places };
      });
      if ("started" in outcome) return outcome.started;
      if (reach.now() - since >= waitMs) {
        log.warn("pool-room", `${who}: ${product.slug} ${env} refused after ${Math.round((reach.now() - since) / 1000)} s: ${outcome.why}`);
        throw new Error(`${outcome.why}. ${placeWords(outcome.ahead)}.`);
      }
      if (!waited) log.info("pool-room", `${who}: ${product.slug} ${env} waits: ${outcome.why}`);
      waited = true;
      await reach.sleep(Math.min(POLL_MS, Math.max(waitMs - (reach.now() - since), 0)));
    }
  } finally {
    stop(false);
  }
}
