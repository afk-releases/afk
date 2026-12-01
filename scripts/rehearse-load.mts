/**
 * A load rehearsal of a server on a board copy (AFK-653, AFK-718): what the
 * real board does to the store, made on purpose, and measured.
 *
 *   npx tsx scripts/rehearse-load.mts --url http://127.0.0.1:<port> \
 *     --db <the server's postgres:// URL> --product <product id> \
 *     --runners <session id>=<token>,… [--minutes 10] [--tabs 6] [--writer 5] [--flood] [--out <file.json>]
 *
 * It brings, for `--minutes`:
 * - **Scripted runners**, one per `--runners` session, speaking the runner
 *   protocol through a real runner's own channel (`runner-channel.ts`,
 *   AFK-1094), so every
 *   write the server makes for a runner is made: a hello every two seconds,
 *   which the server adopts the session from; outbox batches of stream deltas
 *   and assistant messages; tool calls on the session's own MCP servers with
 *   a call id, so the kept result is written; and a memory exchange after
 *   each. Each session's row needs `runner_token_hash` set to the sha256 hex
 *   of its token before the server boots. No real CLI runs, so nothing is
 *   spent.
 * - **Headless tabs** on the busiest screens, counting the live channel's
 *   nudges each receives.
 * - **A probe** timing the product page's API and the Inbox's every two
 *   seconds. Only a 200 is timed; anything else is counted as a failure.
 * - **The writer**, `--writer` session events a second appended through the
 *   store from this process, as a second writer on the database: the SDK's,
 *   quiet, with a status (which nudges) one in ten. `--db` must then name
 *   the server's schema in `search_path`.
 * - **A pool sampler** reading `pg_stat_activity` every second: how many of
 *   the server's connections are busy, and how many wait on a lock.
 *
 * - **`--flood`** (AFK-726) makes each runner a session streaming as fast
 *   as the server will take it: batches of 200 stream deltas, a real
 *   runner's largest (`runner-channel.ts`), each sent the moment the last is
 *   acked, with an assistant message closing each. What it measures is a
 *   session's messages stored per second, `runners.storedPerSecond`.
 *
 * The server's own `AFK_PG_PROFILE=60` log is the statement count and the
 * database time; this script prints the rest, per minute and overall.
 *
 * Tabs need playwright-core, which afk does not depend on: point
 * `AFK_PLAYWRIGHT_CORE` at one (an `npx playwright` cache has it), or pass
 * `--tabs 0`. `AFK_CHROMIUM` names the browser where the one it expects is
 * not installed.
 *
 * Never against the real board: a copy, made inert first (see *The Postgres
 * store*'s rehearsal notes).
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import postgres from "postgres";
import { httpWire, ServerChannel } from "../src/lib/runner-channel.ts";
import { RUNNER_PROTOCOL } from "../src/lib/runner-protocol.ts";

const arg = (name: string, fallback?: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
};

const url = arg("url").replace(/\/$/, "");
const dbUrl = arg("db");
const productId = arg("product");
const runners = arg("runners", "")
  .split(",")
  .filter(Boolean)
  .map((pair) => {
    const [sessionId, token] = pair.split("=");
    return { sessionId, token };
  });
const minutes = Number(arg("minutes", "10"));
const tabCount = Number(arg("tabs", "6"));
const writerRate = Number(arg("writer", "0"));
const flood = process.argv.includes("--flood");
const out = arg("out", "");
const ends = Date.now() + minutes * 60_000;
const minuteOf = (t: number) => Math.floor((t - (ends - minutes * 60_000)) / 60_000);

function log(line: string) {
  console.log(`[rehearse ${new Date().toISOString().slice(11, 19)}] ${line}`);
}

// ---------------------------------------------------------------------------
// Scripted runners

const counts = { batches: 0, entries: 0, mcp: 0, memory: 0, refused: 0 };
/** Under `--flood`, each runner's messages stored per second over the run. */
const perSession: number[] = [];

/**
 * A runner's channel to the server (`runner-channel.ts`), the one a real
 * runner speaks through, over a wire that counts what it carries: each
 * outbox batch and its entries, and each reply that refused.
 */
function channelFor(sessionId: string, token: string): ServerChannel {
  const wire = httpWire(new URL(url), token);
  return new ServerChannel(
    {
      async request(method, path, body, headers) {
        const reply = await wire.request(method, path, body, headers);
        if (reply.status >= 400) counts.refused++;
        else if (path.endsWith("/events")) {
          counts.batches++;
          counts.entries += (JSON.parse(String(body)) as { events: unknown[] }).events.length;
        }
        return reply;
      },
    },
    sessionId,
  );
}

/** The runner's own port, for the server's input and control. It takes everything and says nothing. */
function controlServer(): Promise<number> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(req.url === "/control" ? { result: [] } : {}));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runRunner(sessionId: string, token: string) {
  const port = await controlServer();
  const channel = channelFor(sessionId, token);
  const helloLoop = (async () => {
    while (Date.now() < ends) {
      const { leave } = await channel.hello({ protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port, seq: channel.seq, busy: true });
      if (leave) log(`${sessionId.slice(0, 8)} hello: ${leave}`);
      await sleep(2_000);
    }
  })();
  await sleep(500);
  const cli = randomUUID();
  void channel.deliver((...args) => log(`${sessionId.slice(0, 8)}: ${args.join(" ")}`));
  /** Hand over what the outbox holds, as a real runner's sender does, and wait until it is acknowledged. */
  const send = () => channel.drained();
  const delta = (text: string) => ({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: cli,
  });
  const assistant = (text: string) => ({
    type: "assistant",
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text }],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 20 },
    },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: cli,
  });
  let call = 0;
  if (flood) {
    // As fast as the server takes it (AFK-726): a full outbox, every batch.
    const began = Date.now();
    let stored = 0;
    while (Date.now() < ends) {
      try {
        for (let i = 0; i < 199; i++) channel.send({ message: delta(`word${i} `) });
        channel.send({ message: assistant("A paragraph the rehearsal says.") });
        const n = channel.pending;
        await send();
        stored += n;
      } catch (e) {
        log(`${sessionId.slice(0, 8)}: ${(e as Error).message}`);
        await sleep(2_000);
      }
    }
    perSession.push(stored / ((Date.now() - began) / 1000));
    await helloLoop;
    return;
  }
  while (Date.now() < ends) {
    try {
      // A sentence streamed in deltas, ten a second, as the CLI sends them.
      for (let i = 0; i < 30 && Date.now() < ends; i++) {
        channel.send({ message: delta(`word${i} `) });
        if (i % 5 === 4) await send();
        await sleep(100);
      }
      channel.send({ message: assistant("A paragraph the rehearsal says.") });
      await send();
      // A tool call on the session's own servers, kept under its call id,
      // then the memory exchange that follows a tool call.
      const id = `call-${sessionId.slice(0, 8)}-${++call}`;
      const read =
        call % 2
          ? { server: "harness", name: "read_todo", arguments: { todo_id: "AFK-653" } }
          : { server: "docs", name: "search_docs", arguments: { query: "Postgres" } };
      const answered = await channel.mcp(
        read.server,
        JSON.stringify({ jsonrpc: "2.0", id: call, method: "tools/call", params: { name: read.name, arguments: read.arguments } }),
        { id },
      );
      if (answered.status >= 400 && answered.status !== 202) throw new Error(`mcp/${read.server} ${answered.status} ${answered.body.slice(0, 200)}`);
      counts.mcp++;
      await channel.until("memory", { put: [], delete: [] });
      counts.memory++;
    } catch (e) {
      log(`${sessionId.slice(0, 8)}: ${(e as Error).message}`);
      await sleep(2_000);
    }
  }
  await helloLoop;
}

// ---------------------------------------------------------------------------
// Tabs

const nudges: number[][] = [];
/** The tabs' GETs of `/api/`, by status: a 304 is a read the tab already held (AFK-729). */
const answers = { ok: 0, notModified: 0, other: 0 };

async function openTabs() {
  if (tabCount === 0) return async () => {};
  const where = process.env.AFK_PLAYWRIGHT_CORE ?? "playwright-core";
  // Not a dependency of afk, so typed by hand: only what is used here.
  const { chromium } = (await import(where)) as {
    chromium: {
      launch(o: { headless: boolean; executablePath?: string }): Promise<{
        newPage(): Promise<{
          on(e: "websocket", f: (ws: { on(e: "framereceived", f: (frame: { payload: unknown }) => void): void }) => void): void;
          on(e: "response", f: (r: { url(): string; status(): number; request(): { method(): string } }) => void): void;
          goto(u: string, o: { timeout: number }): Promise<unknown>;
        }>;
        close(): Promise<void>;
      }>;
    };
  };
  // A Chromium of another build than the module expects, where its own is not installed.
  const browser = await chromium.launch({ headless: true, executablePath: process.env.AFK_CHROMIUM || undefined });
  const screens = ["/", `/products/${productId}`, "/inbox", "/activity", "/explorations", `/products/${productId}`];
  for (let i = 0; i < tabCount; i++) {
    const page = await browser.newPage();
    const mine: number[] = [];
    nudges.push(mine);
    page.on("websocket", (ws) => {
      ws.on("framereceived", (frame) => {
        if (String(frame.payload).includes('"changed"')) mine.push(Date.now());
      });
    });
    page.on("response", (r) => {
      if (r.request().method() !== "GET" || !new URL(r.url()).pathname.startsWith("/api/")) return;
      if (r.status() === 200) answers.ok++;
      else if (r.status() === 304) answers.notModified++;
      else answers.other++;
    });
    await page.goto(`${url}${screens[i % screens.length]}`, { timeout: 120_000 }).catch((e) => log(`tab ${i}: ${e.message}`));
  }
  return async () => browser.close();
}

// ---------------------------------------------------------------------------
// The writer

const written = { events: 0 };
/** `--db` carries no password: `AFK_PG_PASSWORD_FILE` names the file that holds it, as the store reads it. */
const pass = process.env.AFK_PG_PASSWORD_FILE ? { pass: readFileSync(process.env.AFK_PG_PASSWORD_FILE, "utf8").trim() } : {};

async function writer() {
  if (writerRate <= 0) return;
  const { openStore } = await import("../src/lib/store");
  const store = openStore(dbUrl);
  const sql = postgres(dbUrl, { max: 1, ...pass });
  const ids = (await sql`SELECT id FROM sessions WHERE status = 'ended' ORDER BY created_at DESC LIMIT 50`).map((r) => r.id as string);
  await sql.end();
  const busy = new Set(runners.map((r) => r.sessionId));
  const targets = ids.filter((id) => !busy.has(id));
  while (Date.now() < ends) {
    const id = targets[written.events % targets.length];
    if (written.events % 10 === 9) await store.appendSessionEvent(id, "status", { status: "idle" });
    else await store.appendSessionEvent(id, "sdk", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "The writer's line." }] } });
    written.events++;
    await sleep(1000 / writerRate);
  }
}

// ---------------------------------------------------------------------------
// The probe and the pool

const timings: Record<string, { at: number; ms: number }[]> = { product: [], inbox: [] };
/** Answers that were not a 200, by endpoint: a latency of a failure is no latency. */
const failures: Record<string, number> = { product: 0, inbox: 0 };

async function probe() {
  const targets = { product: `/api/products/${productId}`, inbox: "/api/inbox" };
  while (Date.now() < ends) {
    for (const [name, path] of Object.entries(targets)) {
      const t = performance.now();
      try {
        const res = await fetch(`${url}${path}`);
        await res.arrayBuffer();
        if (res.ok) timings[name].push({ at: Date.now(), ms: performance.now() - t });
        else failures[name]++;
      } catch {
        failures[name]++;
      }
    }
    await sleep(2_000);
  }
}

const pool: { at: number; busy: number; locked: number; total: number }[] = [];

async function sample() {
  const sql = postgres(dbUrl.replace(/\?.*$/, ""), { max: 1, connection: { application_name: "afk-rehearsal" }, ...pass });
  while (Date.now() < ends) {
    const [row] = await sql`
      SELECT count(*) FILTER (WHERE state IN ('active', 'idle in transaction'))::int AS busy,
             count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS locked,
             count(*)::int AS total
        FROM pg_stat_activity WHERE application_name = 'afk' AND pid <> pg_backend_pid()`;
    pool.push({ at: Date.now(), busy: row.busy, locked: row.locked, total: row.total });
    await sleep(1_000);
  }
  await sql.end();
}

// ---------------------------------------------------------------------------

function pct(values: number[], p: number) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);
}

function summary() {
  const perMinute = Array.from({ length: minutes }, (_, m) => {
    const inMinute = <T extends { at: number }>(xs: T[]) => xs.filter((x) => minuteOf(x.at) === m);
    const p = inMinute(timings.product).map((x) => x.ms);
    const i = inMinute(timings.inbox).map((x) => x.ms);
    const s = inMinute(pool);
    return {
      minute: m + 1,
      nudgesPerTab: nudges.length ? Math.round(nudges.reduce((n, t) => n + t.filter((x) => minuteOf(x) === m).length, 0) / nudges.length) : null,
      productP50: pct(p, 50),
      productP95: pct(p, 95),
      inboxP50: pct(i, 50),
      inboxP95: pct(i, 95),
      poolSaturated: s.length ? s.filter((x) => x.busy >= 10).length / s.length : null,
      poolBusyMean: s.length ? +(s.reduce((n, x) => n + x.busy, 0) / s.length).toFixed(1) : null,
      lockWaitersMax: s.length ? Math.max(...s.map((x) => x.locked)) : null,
    };
  });
  const all = {
    runners: {
      ...counts,
      storedPerSecond: perSession.length ? perSession.map((n) => Math.round(n)) : undefined,
    },
    writer: written,
    probeFailures: failures,
    nudgesPerTabPerMinute: nudges.length ? +(nudges.reduce((n, t) => n + t.length, 0) / nudges.length / minutes).toFixed(1) : null,
    tabApiGets: answers,
    productP50: pct(timings.product.map((x) => x.ms), 50),
    productP95: pct(timings.product.map((x) => x.ms), 95),
    inboxP50: pct(timings.inbox.map((x) => x.ms), 50),
    inboxP95: pct(timings.inbox.map((x) => x.ms), 95),
    poolSaturated: pool.length ? +(pool.filter((x) => x.busy >= 10).length / pool.length).toFixed(3) : null,
    lockWaitersMax: pool.length ? Math.max(...pool.map((x) => x.locked)) : null,
  };
  return { perMinute, all };
}

log(`${runners.length} runners, ${tabCount} tabs, ${minutes} min against ${url}`);
const closeTabs = await openTabs();
const report = setInterval(() => log(JSON.stringify(summary().perMinute.filter((m) => m.productP50 !== null).at(-1))), 60_000);
await Promise.all([...runners.map((r) => runRunner(r.sessionId, r.token)), probe(), sample(), writer()]);
clearInterval(report);
await closeTabs();
const result = summary();
console.log(JSON.stringify(result, null, 2));
if (out) writeFileSync(out, JSON.stringify(result, null, 2));
process.exit(0);
