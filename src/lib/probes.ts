import type { ClockSpec } from "./clock";
import type { PlaceTally } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { connect as http2Connect } from "node:http2";
import { connect as netConnect } from "node:net";
import type { Cell, ProbeArgs, ProbeOutcome, ProbeSpec, ProbeTask } from "./cells/types";
import type { ProbeLine } from "./ops-schedule-types";
import type { PlaceProbeNote } from "./store/place-readings";
import { bucketOf, BUCKETS, DAY_MS, hourOf } from "./route-timings";
import { log } from "./log";

/**
 * Probes of client environments (AFK-1753, T12 of AFK-1676's plan): the
 * readings the measured `targets` gate (AFK-1752) reads of a delivery target,
 * which this board otherwise knows nothing of between deliveries.
 *
 * - **Declared in the Ops policy**, as `probe: <target> <url>` lines in its
 *   `ops-schedule` block, so what is probed is what the user accepted, and
 *   only while the policy is accepted. A target with no line is never probed.
 * - **Beyond a GET** (AFK-4639), a line may name a GET or HEAD with the
 *   status it should answer, a gRPC health check or a TCP connect, each
 *   failing on anything but what it should answer. On a hub they go only to
 *   a cell whose agent says it reads them (`probeArgsFor`), and are unread
 *   elsewhere.
 * - **One GET a minute per URL**, a 30 s timeout, redirects never followed:
 *   a probe reaches only the URL declared, and a redirect is kept as its own
 *   status. A 5xx, a timeout or no answer is a failure, and a timeout counts
 *   at its full 30 s, so a page that never arrives reads as slow too.
 * - **From the product's cell.** Off a hub, a product's cell is this
 *   board's local cell, so this server probes. On a hub, the client's cell
 *   does, through its agent's `probe` task, so the hub fetches nothing of a
 *   client's places itself. A cell that doesn't answer leaves the minute
 *   unread, and a missing reading holds the gate. A tick waits on a cell at
 *   most `ANSWER_WAIT_MS`, so one slow cell never costs the others theirs.
 * - **Kept by the hour** in `place_readings`, with the version the target
 *   last received and the status it answered, in route readings' histogram
 *   buckets, so the route check's own `judge` reads a place as it reads this
 *   board. Kept 31 days, a day past route readings, so the prune never cuts
 *   into any 30 whole days the Quality register's Q13 reads afk's uptime
 *   over (AFK-4479).
 */
export const PROBE_MS = 60_000;
export const PROBE_TIMEOUT_MS = 30_000;
export const KEEP_MS = 31 * DAY_MS;
/** A body read past this many bytes is cut off: a probe times a page, it doesn't download one. */
const MAX_BYTES = 16 * 1024 * 1024;

/**
 * One GET of `url` (or a HEAD), timed to the end of its body. The cell agent
 * runs the same steps (`probe` in `cell-agent/agent.mts`), and
 * `probes-parity.test.ts` holds the two to the same outcomes.
 */
export async function probeUrl(
  url: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
  get: typeof fetch = fetch,
  method: "GET" | "HEAD" = "GET",
  key: string = url,
): Promise<ProbeOutcome> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await get(url, { method, redirect: "manual", signal, headers: { "user-agent": "afk-probe" } });
    let bytes = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
    }
    return { url: key, status: String(res.status), ms: ms(), bytes };
  } catch {
    return signal.aborted ? { url: key, status: "timeout", ms: timeoutMs, bytes: 0 } : { url: key, status: "failed", ms: ms(), bytes: 0 };
  }
}

/** grpc.health.v1's serving statuses, by the number its HealthCheckResponse carries. */
const SERVING_STATUS = ["UNKNOWN", "SERVING", "NOT_SERVING", "SERVICE_UNKNOWN"];

/**
 * A `grpc.health.v1.Health/Check` request for `service`, framed for the
 * wire: a gRPC message's 5-byte prefix, then the protobuf, whose only field
 * is the service's name (field 1, length-delimited). A name is at most 127
 * bytes, so its length is one byte of varint.
 */
export function healthRequest(service: string): Buffer {
  const name = Buffer.from(service.slice(0, 127), "utf8").subarray(0, 127);
  const message = name.length ? Buffer.concat([Buffer.from([0x0a, name.length]), name]) : Buffer.alloc(0);
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(message.length, 1);
  return Buffer.concat([prefix, message]);
}

/** The serving status a framed HealthCheckResponse carries (field 1, a varint), `UNKNOWN` where it carries none. */
export function healthStatus(framed: Buffer): string {
  const message = framed.subarray(5, 5 + (framed.length >= 5 ? framed.readUInt32BE(1) : 0));
  for (let i = 0; i < message.length; ) {
    const tag = message[i++];
    if (tag === 0x08) {
      let v = 0;
      for (let shift = 0; i < message.length && shift < 28; shift += 7) {
        const b = message[i++];
        v |= (b & 0x7f) << shift;
        if (!(b & 0x80)) break;
      }
      return SERVING_STATUS[v] ?? `status-${v}`;
    }
    break;
  }
  return "UNKNOWN";
}

/**
 * One gRPC health check (AFK-4639): `grpc.health.v1.Health/Check` over
 * HTTP/2, in the clear or over TLS, timed to its trailers. It answers the
 * serving status, `grpc-<code>` where the call failed, the HTTP status
 * where the server answered something other than gRPC, or `timeout` or
 * `failed` where it answered nothing. The cell agent runs the same steps.
 */
export function probeGrpc(key: string, spec: Extract<ProbeSpec, { kind: "grpc" }>, timeoutMs: number): Promise<ProbeOutcome> {
  const started = performance.now();
  return new Promise((resolve) => {
    let over = false;
    const host = spec.host.includes(":") ? `[${spec.host}]` : spec.host;
    const client = http2Connect(`${spec.tls ? "https" : "http"}://${host}:${spec.port}`);
    const end = (status: string, bytes = 0, ms = Math.round(performance.now() - started)) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      client.destroy();
      resolve({ url: key, status, ms, bytes });
    };
    const timer = setTimeout(() => end("timeout", 0, timeoutMs), timeoutMs);
    client.on("error", () => end("failed"));
    const req = client.request({
      ":method": "POST",
      ":path": "/grpc.health.v1.Health/Check",
      "content-type": "application/grpc",
      te: "trailers",
      "user-agent": "afk-probe",
    });
    let http = 0;
    let grpc: string | undefined;
    const chunks: Buffer[] = [];
    req.on("response", (h) => {
      http = Number(h[":status"]);
      if (h["grpc-status"] !== undefined) grpc = String(h["grpc-status"]);
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("trailers", (t) => {
      if (t["grpc-status"] !== undefined) grpc = String(t["grpc-status"]);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (http !== 200) end(String(http || "failed"), body.length);
      else if (grpc !== "0") end(grpc === undefined ? "failed" : `grpc-${grpc}`, body.length);
      else end(healthStatus(body), body.length);
    });
    req.on("error", () => end("failed"));
    req.end(healthRequest(spec.service));
  });
}

/** One TCP connect (AFK-4639), timed to the connection: `open`, `refused`, `timeout` or `failed`. Nothing is sent. */
export function probeTcp(key: string, spec: Extract<ProbeSpec, { kind: "tcp" }>, timeoutMs: number): Promise<ProbeOutcome> {
  const started = performance.now();
  return new Promise((resolve) => {
    let over = false;
    const socket = netConnect({ host: spec.host, port: spec.port });
    const end = (status: string, ms = Math.round(performance.now() - started)) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ url: key, status, ms, bytes: 0 });
    };
    const timer = setTimeout(() => end("timeout", timeoutMs), timeoutMs);
    socket.on("connect", () => end("open"));
    socket.on("error", (e: NodeJS.ErrnoException) => end(e.code === "ECONNREFUSED" ? "refused" : "failed"));
  });
}

/** One probe in any form (AFK-4639). */
export async function probeTask(task: ProbeTask, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ProbeOutcome> {
  const { key, spec } = task;
  if (spec.kind === "http") return await probeUrl(spec.url, timeoutMs, fetch, spec.method, key);
  if (spec.kind === "grpc") return await probeGrpc(key, spec, timeoutMs);
  return await probeTcp(key, spec, timeoutMs);
}

/** The outcome a line in another form than a bare GET passes on (AFK-4639): its status, SERVING, or open. Null for a bare GET. */
export function expectOf(line: Pick<ProbeLine, "probe">): string | null {
  const p = line.probe;
  if (!p) return null;
  return p.kind === "http" ? p.expect : p.kind === "grpc" ? "SERVING" : "open";
}

/**
 * Whether a probe's outcome is a failure: for a bare GET a 5xx, or no answer
 * at all; for a line that names what it should answer, anything else.
 */
export function failed(status: string, expect: string | null = null): boolean {
  if (expect !== null) return status !== expect;
  return !/^\d+$/.test(status) || Number(status) >= 500;
}

/**
 * What to ask a product's cell this minute (AFK-4639): every bare GET, and
 * the other forms only where its agent says it reads them. The lines left
 * out are unread this minute, rather than run by an agent that doesn't know
 * them and recorded as false failures.
 */
export function probeArgsFor(lines: ProbeLine[], timeoutMs: number, readsForms: boolean): { args: ProbeArgs; skipped: string[] } {
  const urls = [...new Set(lines.filter((l) => !l.probe).map((l) => l.url))];
  const forms = new Map<string, ProbeTask>();
  for (const l of lines) if (l.probe) forms.set(l.url, { key: l.url, spec: l.probe });
  if (!readsForms) return { args: { urls, timeoutMs }, skipped: [...forms.keys()] };
  return { args: { urls, timeoutMs, ...(forms.size ? { probes: [...forms.values()] } : {}) }, skipped: [] };
}

/** Whether a cell's agent runs the probe forms beyond a bare GET, as its last hello said. */
export const readsProbeForms = (cell: Pick<Cell, "probeForms">): boolean => cell.probeForms === true;

/** A minute's outcomes of one product as tallies, one per target, URL and status, each target under the version it last received. */
export function tallyProbes(
  productId: string,
  lines: ProbeLine[],
  outcomes: ProbeOutcome[],
  versions: Map<string, string>,
  now: Date,
): PlaceTally[] {
  const hour = hourOf(now.getTime());
  const out = new Map<string, PlaceTally>();
  for (const o of outcomes) {
    for (const line of lines.filter((l) => l.url === o.url)) {
      const version = versions.get(line.target) ?? "";
      const key = `${line.target} ${o.url} ${o.status}`;
      let t = out.get(key);
      if (!t) {
        t = { productId, target: line.target, url: o.url, hour, version, status: o.status, requests: 0, errors: 0, histogram: new Array(BUCKETS).fill(0), bytes: 0, bytesMax: 0 };
        out.set(key, t);
      }
      t.requests++;
      if (failed(o.status, expectOf(line))) t.errors++;
      t.histogram[bucketOf(o.ms)]++;
      t.bytes += o.bytes;
      t.bytesMax = Math.max(t.bytesMax, o.bytes);
    }
  }
  return [...out.values()];
}

/** A minute's outcomes as each line's note: a URL two targets name is a note under each. A URL the cell didn't answer for gives none. */
export function probeNotes(lines: ProbeLine[], outcomes: ProbeOutcome[]): PlaceProbeNote[] {
  return lines.flatMap((l) => {
    const o = outcomes.find((x) => x.url === l.url);
    return o ? [{ target: l.target, url: l.url, status: o.status, ms: o.ms, failed: failed(o.status, expectOf(l)) }] : [];
  });
}

export interface ProbeWorld {
  listProducts: () => Promise<Pick<Product, "id" | "slug">[]>;
  /** The probes the product's accepted Ops policy declares; none where it isn't accepted. */
  probesOf: (productId: string) => Promise<ProbeLine[]>;
  /** What a target last received, or '' before any delivery. */
  versionOf: (productId: string, target: string) => Promise<string>;
  /**
   * Each line's probe from the product's cell, once per key; null where its
   * cell couldn't be asked or didn't answer. `skipped` names the keys its
   * cell's agent doesn't read yet (AFK-4639), left unread this minute.
   */
  probe: (productId: string, lines: ProbeLine[], timeoutMs: number) => Promise<{ outcomes: ProbeOutcome[]; skipped: string[] } | null>;
  addPlaceTallies: (tallies: PlaceTally[]) => Promise<void>;
  /** Each probed URL's outcome this minute, as its last one and its run of failures (AFK-2877). */
  notePlaceProbes: (productId: string, notes: PlaceProbeNote[], atIso: string) => Promise<void>;
  prunePlaceReadings: (beforeIso: string) => Promise<void>;
}

/**
 * How long a tick waits on a product's answer before naming it unread this
 * minute: under a minute, so one slow or wedged cell never holds the next
 * tick, and every other product keeps its reading (AFK-2077). The answer is
 * still kept when it comes, under the tick it was asked at.
 */
export const ANSWER_WAIT_MS = 45_000;

/**
 * Each product's ask still unanswered, by product id: a product is asked
 * once at a time, so a wedged cell gathers no pile of asks. On `globalThis`,
 * as a clock's guard is, since the module can load more than once.
 */
const g = globalThis as unknown as { __afkProbesAsking?: Map<string, Promise<unknown>> };
const asking = (g.__afkProbesAsking ??= new Map());

/**
 * Probe every declared URL of every product once, and keep what each
 * answered. A product whose cell didn't answer, hasn't yet, or is still on
 * an earlier minute's ask is named unread.
 */
export async function probePlaces(
  world: ProbeWorld,
  now: Date,
  opts: { waitMs?: number; inFlight?: Map<string, Promise<unknown>> } = {},
): Promise<{ products: number; probes: number; unread: string[]; older: string[] }> {
  const waitMs = opts.waitMs ?? ANSWER_WAIT_MS;
  const inFlight = opts.inFlight ?? asking;
  const unread: string[] = [];
  const older: string[] = [];
  let products = 0;
  let probes = 0;
  const declared = await Promise.all(
    (await world.listProducts()).map(async (p) => ({ product: p, lines: await world.probesOf(p.id).catch(() => [] as ProbeLine[]) })),
  );
  await Promise.all(
    declared
      .filter((d) => d.lines.length > 0)
      .map(async ({ product, lines }) => {
        if (inFlight.has(product.id)) {
          unread.push(product.slug);
          return;
        }
        const ask = (async () => {
          const keys = new Set(lines.map((l) => l.url));
          const answer = await world.probe(product.id, lines, PROBE_TIMEOUT_MS).catch(() => null);
          if (!answer) return null;
          if (answer.skipped.length) older.push(product.slug);
          const skipped = new Set(answer.skipped);
          const outcomes = answer.outcomes.filter((o) => keys.has(o.url) && !skipped.has(o.url));
          const targets = [...new Set(lines.map((l) => l.target))];
          const versions = new Map(await Promise.all(targets.map(async (t) => [t, await world.versionOf(product.id, t)] as const)));
          await world.addPlaceTallies(tallyProbes(product.id, lines, outcomes, versions, now));
          await world.notePlaceProbes(product.id, probeNotes(lines, outcomes), now.toISOString());
          return outcomes.length;
        })();
        inFlight.set(product.id, ask);
        let late = false;
        ask
          .catch((e) => {
            if (late) log.warn("probes", `keeping ${product.slug}'s late answer failed: ${e instanceof Error ? e.message : e}`);
          })
          .finally(() => inFlight.delete(product.id));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"late">((r) => {
          timer = setTimeout(() => r("late"), waitMs);
          timer.unref?.();
        });
        const answered = await Promise.race([ask, deadline]).finally(() => clearTimeout(timer));
        if (answered === "late") late = true;
        if (answered === "late" || answered === null) {
          unread.push(product.slug);
          return;
        }
        products++;
        probes += answered;
      }),
  );
  await world.prunePlaceReadings(new Date(now.getTime() - KEEP_MS).toISOString());
  return { products, probes, unread, older };
}

/**
 * The `place_down` source on a product with a probed serving place, made
 * once per process and product, as `hub_server`'s is; a source someone
 * disabled stays disabled, since the write leaves `enabled` as it stands.
 */
const gm = globalThis as unknown as { __afkPlaceDownMade?: Map<string, Promise<void>> };
const made = (gm.__afkPlaceDownMade ??= new Map());
export function ensurePlaceDownSource(productId: string): Promise<void> {
  let p = made.get(productId);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("./store/bound/alert-poll");
      const { PLACE_DOWN_LABEL } = await import("./watched-places");
      await upsertAlertSource({ productId, kind: "place_down", label: PLACE_DOWN_LABEL });
    })();
    made.set(productId, p);
    // Failed: tried again at the next tick.
    p.catch(() => made.delete(productId));
  }
  return p;
}

/** How long the hub waits on a cell's answer: the probes' timeout, and a poll's turn to hand it over. */
const CELL_ANSWER_MS = PROBE_TIMEOUT_MS + 30_000;

export const platformProbeWorld: ProbeWorld = {
  listProducts: async () => (await import("./store/bound/products")).listProducts(),
  // The policy's probes, and `prd`'s `prod_health` where it serves `prd` (AFK-2877); a probed serving place gets its `place_down` source.
  probesOf: async (productId) => {
    const { platformOpsWorld, readOpsPolicy } = await import("./ops-wakes");
    const policy = await readOpsPolicy(productId, platformOpsWorld);
    if (policy.status !== "accepted") return [];
    const { probeLinesOf, probedServingPlaces } = await import("./watched-places");
    if (probedServingPlaces(policy.schedule).length > 0) await ensurePlaceDownSource(productId).catch((e) => log.warn("probes", "the place_down alert source", e));
    return probeLinesOf(policy.schedule);
  },
  // What the target last received, however many deliveries since were refused or failed (AFK-2012).
  versionOf: async (productId, target) => (await (await import("./store/bound/deliveries")).lastDelivered(productId, target))?.version ?? "",
  probe: async (productId, lines, timeoutMs) => {
    const { onHub } = await import("./hub");
    if (!onHub()) {
      const { args } = probeArgsFor(lines, timeoutMs, true);
      const outcomes = await Promise.all([...args.urls.map((u) => probeUrl(u, timeoutMs)), ...(args.probes ?? []).map((t) => probeTask(t, timeoutMs))]);
      return { outcomes, skipped: [] };
    }
    const { cellOfProduct } = await import("./capacity");
    const cell = await cellOfProduct(productId);
    if (!cell) return null;
    const { args, skipped } = probeArgsFor(lines, timeoutMs, readsProbeForms(cell));
    if (args.urls.length === 0 && !args.probes?.length) return { outcomes: [], skipped };
    const { askCell } = await import("./cells/coordinator");
    return { outcomes: (await askCell(cell.id, { action: "probe", args }, CELL_ANSWER_MS)).outcomes, skipped };
  },
  addPlaceTallies: async (t) => (await import("./store/bound/place-readings")).addPlaceTallies(t),
  notePlaceProbes: async (productId, notes, at) => (await import("./store/bound/place-readings")).notePlaceProbes(productId, notes, at),
  prunePlaceReadings: async (before) => (await import("./store/bound/place-readings")).prunePlaceReadings(before),
};

/** Once a minute, on a Mac and on a hub's leader. A product whose cell didn't answer is named in the log once per tick. */
export const probeClock: ClockSpec = {
  name: "probe clock",
  everyMs: PROBE_MS,
  tick: async (now) => {
    const r = await probePlaces(platformProbeWorld, now);
    if (r.unread.length) log.warn("probes", `no answer from the cell of ${r.unread.join(", ")} this minute`);
    if (r.older.length) log.warn("probes", `the cell of ${r.older.join(", ")} runs an agent that reads only a bare GET, so its other probes are unread this minute`);
    return r;
  },
};
