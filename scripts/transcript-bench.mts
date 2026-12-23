/**
 * Times a session's page (AFK-14901): how long a long transcript takes to
 * open, and what each key in its message box costs, idle and while the
 * session streams. Run from a Do's pod against a copy, never by a check:
 *
 *   node --import tsx scripts/transcript-bench.mts --url <copy> --session <id> \
 *     [--page <path>] [--keys 30] [--engine chromium|webkit|all]
 *
 * It prints one JSON object, an entry for each engine it ran:
 * - `firstFrameBytes`: the session stream's opening `state` frame;
 * - `opening`: the longest task and the blocking time (each task's time past
 *   50 ms) from navigation until the page has been quiet for 2 s;
 * - `idle` and `streaming`: per key, the main thread's time and its script,
 *   style and layout parts, the time from the key to the frame after it, and
 *   the components that rendered;
 * - `stream`: the main thread's share over 3 s while a fake stream feeds the
 *   page about 60 text deltas a second, and the components each frame rendered.
 *
 * How each is read is exploration AFK-14886's method ("Cloning and running a
 * checkout of your own"): CDP's `Performance.getMetrics` differenced around
 * the act (Chromium only); the page's `EventSource` wrapped, so its stream
 * can be fed deltas the server never sent; and a stand-in for React
 * DevTools' hook that counts, at each commit, the components that did work.
 * Playwright's WebKit runs where it is installed, and is not Safari: it gives
 * no CDP figures and no long tasks, so those read null there.
 *
 * The browser goes through `HTTPS_PROXY`, as a session pod's must. Chromium
 * is the headless shell under /opt/ms-playwright or /opt/afk/ms-playwright
 * (`AFK_BENCH_CHROMIUM` names another).
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export interface Args {
  url: string;
  session: string;
  page: string;
  keys: number;
  engines: ("chromium" | "webkit")[];
}

export function readArgs(argv: string[]): Args {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: "string" },
      session: { type: "string" },
      page: { type: "string" },
      keys: { type: "string", default: "30" },
      engine: { type: "string", default: "all" },
    },
  });
  if (!values.url || !values.session) throw new Error("usage: transcript-bench --url <copy> --session <id> [--page <path>] [--keys 30] [--engine chromium|webkit|all]");
  const engine = values.engine!;
  if (!["chromium", "webkit", "all"].includes(engine)) throw new Error(`--engine is chromium, webkit or all, not ${engine}`);
  const keys = Number(values.keys);
  if (!Number.isInteger(keys) || keys < 1) throw new Error(`--keys is a whole number of keys, not ${values.keys}`);
  return {
    url: values.url.replace(/\/$/, ""),
    session: values.session,
    page: values.page ?? `/sessions/${values.session}`,
    keys,
    engines: engine === "all" ? ["chromium", "webkit"] : [engine as "chromium" | "webkit"],
  };
}

/** A task's time past 50 ms, summed: Lighthouse's total blocking time. */
export function blockingMs(tasks: number[]): number {
  return round(tasks.reduce((n, d) => n + Math.max(0, d - 50), 0));
}

/** CDP's durations, in seconds, as `Performance.getMetrics` names them. */
export type Metrics = Record<"TaskDuration" | "ScriptDuration" | "RecalcStyleDuration" | "LayoutDuration", number>;

/** What `after` holds past `before`, in milliseconds a key. */
export function perKey(before: Metrics, after: Metrics, keys: number) {
  const ms = (k: keyof Metrics) => round(((after[k] - before[k]) * 1000) / keys);
  return { mainThreadMs: ms("TaskDuration"), scriptMs: ms("ScriptDuration"), styleMs: ms("RecalcStyleDuration"), layoutMs: ms("LayoutDuration") };
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Set in the page before React loads. The hook's walk is React DevTools': a
 * subtree whose child is its alternate's child bailed out and is skipped,
 * and a component counts where its fiber's PerformedWork flag (1) is set.
 */
export const IN_PAGE = String.raw`(() => {
  const b = (window.__bench = { renders: 0, commits: 0, tasks: [], keyToFrame: [], sources: [], frame: null, feeding: null, fed: 0 });
  const COMPONENT = new Set([0, 1, 11, 14, 15]);
  const count = (root) => {
    let n = 0;
    const stack = [root];
    while (stack.length) {
      const f = stack.pop();
      if (COMPONENT.has(f.tag) && (f.flags & 1)) n++;
      const reused = f.alternate && f.child === f.alternate.child;
      if (!reused) for (let c = f.child; c; c = c.sibling) stack.push(c);
    }
    return n;
  };
  let id = 0;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject(r) { this.renderers.set(++id, r); return id; },
    onCommitFiberRoot(_id, root) { b.commits++; b.renders += count(root.current); },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
    checkDCE() {},
  };
  const Real = window.EventSource;
  window.EventSource = class extends Real {
    constructor(url, init) {
      super(url, init);
      b.sources.push(this);
      this.addEventListener("state", (e) => { if (b.frame === null) b.frame = e.data; });
    }
  };
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) b.tasks.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
  } catch {}
  addEventListener("keydown", (e) => {
    const at = e.timeStamp;
    requestAnimationFrame(() => setTimeout(() => b.keyToFrame.push(performance.now() - at), 0));
  }, true);
  /** Feed the newest stream text deltas at about 60 a second, as a model's message streams. */
  b.feed = (sessionId) => {
    const es = b.sources[b.sources.length - 1];
    let seq = 1e12;
    const send = (event) => es.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ seq: ++seq, sessionId, type: "sdk", createdAt: new Date().toISOString(), payload: { type: "stream_event", event } }) }));
    send({ type: "message_start", message: { id: "msg_bench", role: "assistant", content: [] } });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    b.feeding = setInterval(() => { b.fed++; send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "word" + (b.fed % 7 ? " " : ".\n\n") } }); }, 1000 / 60);
  };
  b.stop = () => clearInterval(b.feeding);
})();`;

/** The message box, by the words it holds empty (SessionPanel.tsx). */
const COMPOSER = /^(Ask Claude…|Ask the agent…|Queue another message…|Session ended — sending resumes it)$/;

type Page = import("@playwright/test").Page;
type Cdp = import("@playwright/test").CDPSession | null;

async function metrics(cdp: Cdp): Promise<Metrics | null> {
  if (!cdp) return null;
  const { metrics } = (await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] };
  const of = (name: string) => metrics.find((m) => m.name === name)?.value ?? 0;
  return { TaskDuration: of("TaskDuration"), ScriptDuration: of("ScriptDuration"), RecalcStyleDuration: of("RecalcStyleDuration"), LayoutDuration: of("LayoutDuration") };
}

const bench = <T,>(page: Page, fn: string) => page.evaluate(`(() => { const b = window.__bench; return ${fn}; })()`) as Promise<T>;

/** Type `keys` letters into the message box, a frame apart, and read what they cost. */
async function typeKeys(page: Page, cdp: Cdp, keys: number) {
  const box = page.getByPlaceholder(COMPOSER);
  await box.click();
  const [renders, commits] = await bench<[number, number]>(page, "[b.renders, b.commits]");
  await bench(page, "(b.keyToFrame = [], 0)");
  const before = await metrics(cdp);
  const words = "the quick brown fox jumps over the lazy dog ";
  for (let i = 0; i < keys; i++) {
    await page.keyboard.type(words[i % words.length]);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
  }
  const after = await metrics(cdp);
  const [rendersAfter, commitsAfter, delays] = await bench<[number, number, number[]]>(page, "[b.renders, b.commits, b.keyToFrame]");
  return {
    keys,
    ...(before && after ? perKey(before, after, keys) : { mainThreadMs: null, scriptMs: null, styleMs: null, layoutMs: null }),
    keyToFrameMs: median(delays),
    componentsPerKey: round((rendersAfter - renders) / keys),
    commitsPerKey: round((commitsAfter - commits) / keys),
  };
}

async function launch(engine: "chromium" | "webkit") {
  const pw = await import("@playwright/test");
  const proxy = process.env.HTTPS_PROXY ? proxyOf(process.env.HTTPS_PROXY) : undefined;
  if (engine === "webkit") {
    if (!existsSync(pw.webkit.executablePath())) return null;
    return pw.webkit.launch({ proxy });
  }
  if (!process.env.FONTCONFIG_FILE && existsSync("/opt/afk/etc/fonts/fonts.conf")) process.env.FONTCONFIG_FILE = "/opt/afk/etc/fonts/fonts.conf";
  return pw.chromium.launch({ proxy, executablePath: chromiumPath(), args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
}

function proxyOf(url: string) {
  const u = new URL(url);
  return u.password ? { server: `${u.protocol}//${u.host}`, username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : { server: url };
}

function chromiumPath(): string | undefined {
  if (process.env.AFK_BENCH_CHROMIUM) return process.env.AFK_BENCH_CHROMIUM;
  for (const root of ["/opt/ms-playwright", "/opt/afk/ms-playwright"]) {
    if (!existsSync(root)) continue;
    for (const dir of readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()) {
      const exe = path.join(root, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (existsSync(exe)) return exe;
    }
  }
  return undefined;
}

/** A page with the bench set in it, and CDP where the engine speaks it. */
async function pageIn(browser: import("@playwright/test").Browser, engine: "chromium" | "webkit") {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
  await context.addInitScript({ content: IN_PAGE });
  const page = await context.newPage();
  const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
  if (cdp) await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  return { page, cdp };
}

/** Opening: from navigation until the stream's frame is drawn and the page has had 2 s with no long task. */
async function open(page: Page, args: Args, longTasks: boolean) {
  const started = Date.now();
  await page.goto(`${args.url}${args.page}`, { waitUntil: "commit", timeout: 120_000 });
  await page.waitForFunction(() => (window as unknown as { __bench: { frame: string | null } }).__bench.frame !== null, null, { timeout: 180_000, polling: 100 });
  await page.locator(".cc-row").first().waitFor({ timeout: 180_000 });
  let quietSince = Date.now();
  let seen = 0;
  while (Date.now() - quietSince < 2_000 && Date.now() - started < 120_000) {
    await page.waitForTimeout(250);
    const n = await bench<number>(page, "b.tasks.length");
    if (n !== seen) [seen, quietSince] = [n, Date.now()];
  }
  const tasks = (await bench<[number, number][]>(page, "b.tasks")).map(([, d]) => d);
  const firstFrameBytes = await bench<number>(page, "new Blob([b.frame]).size");
  await bench(page, "(b.frame = '', 0)");
  const drawn = await bench<{ rows: number; elements: number }>(page, "({ rows: document.querySelectorAll('.cc-row').length, elements: document.getElementsByTagName('*').length })");
  return { firstFrameBytes, ...drawn, opening: longTasks ? openingOf(tasks) : { longestTaskMs: null, blockingMs: null, longTasks: null } };
}

/** Opening's long tasks, in milliseconds. */
export function openingOf(tasks: number[]) {
  return { longestTaskMs: tasks.length ? round(Math.max(...tasks)) : 0, blockingMs: blockingMs(tasks), longTasks: tasks.length };
}

/** The fake stream alone: half a second to warm, then 3 s read. It feeds on afterwards, for typing. */
async function streamAlone(page: Page, cdp: Cdp, session: string) {
  await page.evaluate((id) => (window as unknown as { __bench: { feed: (id: string) => void } }).__bench.feed(id), session);
  await page.waitForTimeout(500);
  const [r0, c0, f0] = await bench<[number, number, number]>(page, "[b.renders, b.commits, b.fed]");
  const m0 = await metrics(cdp);
  const t0 = Date.now();
  await page.waitForTimeout(3_000);
  const m1 = await metrics(cdp);
  const seconds = (Date.now() - t0) / 1000;
  const [r1, c1, f1] = await bench<[number, number, number]>(page, "[b.renders, b.commits, b.fed]");
  return {
    deltasPerSecond: round((f1 - f0) / seconds),
    mainThreadShare: m0 && m1 ? round((m1.TaskDuration - m0.TaskDuration) / seconds) : null,
    frames: c1 - c0,
    componentsPerFrame: c1 > c0 ? round((r1 - r0) / (c1 - c0)) : 0,
  };
}

async function run(args: Args, engine: "chromium" | "webkit") {
  const browser = await launch(engine);
  if (!browser) return { skipped: "Playwright's WebKit is not installed here" };
  try {
    const { page, cdp } = await pageIn(browser, engine);
    const opened = await open(page, args, engine === "chromium");
    const idle = await typeKeys(page, cdp, args.keys);
    const stream = await streamAlone(page, cdp, args.session);
    const streaming = await typeKeys(page, cdp, args.keys);
    await bench(page, "(b.stop(), 0)");
    const version = await page.request.get(`${args.url}/api/version`).then((r) => (r.ok() ? r.json() : null)).catch(() => null);
    return { version, ...opened, idle, stream, streaming };
  } finally {
    await browser.close();
  }
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  const out: Record<string, unknown> = { url: args.url, page: args.page, session: args.session, at: new Date().toISOString() };
  for (const engine of args.engines) out[engine] = await run(args, engine);
  console.log(JSON.stringify(out));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`transcript-bench: ${(e as Error).message}`);
    process.exit(1);
  });
}
