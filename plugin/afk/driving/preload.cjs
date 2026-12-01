/*
 * afk's kit, preloaded into a product's own Playwright run from outside
 * (AFK-1861, as AFK-1849's spike proved it; its record is doc 17d97d77). A
 * journey's slow run is the product's own command, given
 *
 *   NODE_OPTIONS="--require <this file>" AFK_KIT_OUT=<dir>
 *
 * and a blob reporter afk appends, so the test and its config import
 * nothing of afk's. In every context the test makes it adds the cursor
 * (`cursor.js`), paces every action (`pace.cjs`) and records every page,
 * appending each recording's path, zero and scale to
 * `<AFK_KIT_OUT>/sources-<pid>.jsonl`. afk composes the clip from those and
 * the report's named steps (`journey-record.ts`). With `AFK_KIT_OUT` unset it
 * does nothing, so it is inert in the runner's own process and anywhere else
 * NODE_OPTIONS reaches.
 *
 * How it reaches the test: a `Module._load` hook waits for the worker's
 * first `require("playwright-core")`, then listens on its client
 * instrumentation, the hooks @playwright/test uses for its own traces.
 * @playwright/test adds its own listener per test, after this one, and fills
 * in the test's context options only where a key is unset, so the kit's work
 * is a `tail` listener that `head` moves to the end of the list before every
 * context: it then sees the test's own options, and changes only the pixel
 * density (`kitContext`). The instrumentation's `removeListener` splices
 * `indexOf(l)`, which removes the last listener where `l` isn't there:
 * `tail` is always there.
 *
 * A step that only checks the screen passes in milliseconds, so it would
 * never be seen (AFK-3686). So each top-level `test.step` that passes holds
 * its end state for `HOLD_MS` before it ends, and the kit appends where and
 * how long, on which worker, to `<AFK_KIT_OUT>/holds-<pid>.jsonl`, which the composer never
 * cuts. The hook wraps `step` on `@playwright/test`'s test, and on every test
 * its `extend` and `mergeTests` make, passing the caller's location on so
 * the report still places each step in the test rather than here.
 *
 * Playwright 1.64 records with `page.screencast`; an older one with
 * `recordVideo` set on the context as it is made, its zero approximate
 * (about 0.3 s early). Chromium is launched with a device scale of 2, and a
 * desktop context's scale of 1 or none is raised to 2 (CSS layout is the
 * same at 2x), so the frames fill the file rather than sitting padded in it.
 * A mobile context keeps the scale its device gives.
 *
 * A page has one screencast, sized by its first client (AFK-3685). The
 * test's own trace adds one with no size as tracing starts, before the
 * kit's, and that fits the screencast to 800 wide, so afk appends
 * `--trace off` to the slow run (`slowCheck` in `journey-record.ts`); a
 * failed step is read from the blob report, not the trace. A config's
 * `use.video` takes the screencast first in the same way, and no flag turns
 * it off, so such a product's recording is padded.
 */
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");

/**
 * What the kit adds to a context's options, as the test left them: a desktop
 * context's scale of 1 or none raised to 2, and, recording by `recordVideo`,
 * where it records to.
 */
function kitContext(options, { byVideo, out, size }) {
  const add = {};
  if (!options.isMobile && (options.deviceScaleFactor === undefined || options.deviceScaleFactor === 1)) add.deviceScaleFactor = 2;
  if (byVideo && !options.recordVideo) {
    const { width, height } = size(options.viewport || { width: 1280, height: 720 });
    add.recordVideo = { dir: out, size: { width, height } };
  }
  return add;
}

module.exports = { kitContext };

const out = process.env.AFK_KIT_OUT;

if (out) {
  const CURSOR = path.join(__dirname, "cursor.js");
  const pace = require("./pace.cjs").default;
  const { screencastSize } = require("./rec.cjs");
  // The file's first frame precedes start() by this (AFK-517), and a test
  // ends on its last assertion, so a page is held this long before it stops
  // and its result reaches the file: clip-core's TAIL_MS.
  const SCREENCAST_LAG_MS = 35;
  const TAIL_MS = 4000;
  const HOLD_MS = 3500;
  const sources = path.join(out, `sources-${process.pid}.jsonl`);
  const holds = path.join(out, `holds-${process.pid}.jsonl`);
  const attached = new WeakSet();
  /** Each page recorded, with its source. */
  const recording = new Map();
  let byVideo = process.env.AFK_KIT_VIDEO === "recordVideo";
  let n = 0;

  const record = async (page) => {
    if (recording.has(page)) return;
    const zero = Date.now();
    fs.mkdirSync(out, { recursive: true });
    await pace({ page });
    const viewport = page.viewportSize() || { width: 1280, height: 720 };
    const { width, height, scale } = screencastSize(viewport);
    const worker = Number(process.env.TEST_WORKER_INDEX);
    if (!byVideo) {
      const file = path.join(out, `w${worker}-p${process.pid}-${++n}.webm`);
      recording.set(page, { path: file, zero: Date.now() - SCREENCAST_LAG_MS, scale, viewport, worker, by: "screencast" });
      await page.screencast.start({ path: file, size: { width, height } });
    } else {
      recording.set(page, { path: await page.video().path(), zero, scale, viewport, worker, by: "recordVideo" });
    }
    page.once("close", () => void finish(page));
  };

  const finish = async (page) => {
    const source = recording.get(page);
    if (!source || source.done) return;
    source.done = true;
    if (source.by === "screencast") await page.screencast.stop().catch(() => {});
    source.end = Date.now();
    fs.appendFileSync(sources, JSON.stringify(source) + "\n");
  };

  const adjust = (options) => kitContext(options, { byVideo, out, size: screencastSize });

  const tail = {
    async runBeforeCreateBrowserContext(options) {
      Object.assign(options, adjust(options));
    },
    async runAfterCreateBrowserContext(context) {
      await context.addInitScript({ path: CURSOR });
      context.on("page", (p) => record(p).catch((e) => console.error("afk kit:", e.message)));
      for (const p of context.pages()) await record(p);
    },
    async runBeforeCloseBrowserContext(context) {
      if (context.pages().some((p) => recording.has(p))) await new Promise((r) => setTimeout(r, TAIL_MS));
      await Promise.all(context.pages().map(finish));
    },
  };

  /** The test's own frame that called `step`: the first outside this file. */
  const callerLocation = () => {
    for (const line of (new Error().stack || "").split("\n").slice(1)) {
      const m = /\(?((?:file:\/\/)?[^()\s]+):(\d+):(\d+)\)?$/.exec(line.trim());
      if (m && !m[1].endsWith(__filename) && !m[1].startsWith("node:")) return { file: m[1].replace(/^file:\/\//, ""), line: Number(m[2]), column: Number(m[3]) };
    }
    return undefined;
  };
  let depth = 0;
  const holding = new WeakSet();
  const holdSteps = (test) => {
    if (typeof test !== "function" || holding.has(test) || typeof test.step !== "function") return test;
    holding.add(test);
    const step = test.step;
    test.step = function (title, body, options = {}) {
      const top = depth === 0;
      const location = options.location || callerLocation();
      depth++;
      const held = async (...args) => {
        const result = await body(...args);
        if (top) {
          const at = Date.now();
          const info = test.info();
          if (info.timeout > 0) info.setTimeout(info.timeout + HOLD_MS);
          await new Promise((r) => setTimeout(r, HOLD_MS));
          fs.appendFileSync(holds, JSON.stringify({ at, ms: HOLD_MS, worker: Number(process.env.TEST_WORKER_INDEX) }) + "\n");
        }
        return result;
      };
      return Promise.resolve(step(title, typeof body === "function" ? held : body, location ? { ...options, location } : options)).finally(() => depth--);
    };
    Object.assign(test.step, step);
    const extend = test.extend;
    if (typeof extend === "function") test.extend = function (...args) {
      return holdSteps(extend.apply(this, args));
    };
    return test;
  };
  const holdOn = (loaded) => {
    if (!loaded || attached.has(loaded)) return;
    attached.add(loaded);
    holdSteps(loaded.test);
    holdSteps(loaded);
    const merge = loaded.mergeTests;
    if (typeof merge === "function") loaded.mergeTests = (...tests) => holdSteps(merge(...tests));
  };

  const load = Module._load;
  Module._load = function (request, parent) {
    const loaded = load.apply(this, arguments);
    if (request === "@playwright/test" || request === "playwright/test") holdOn(loaded);
    if (request === "playwright-core" && loaded && loaded._instrumentation && !attached.has(loaded)) {
      attached.add(loaded);
      const from = path.dirname((parent && parent.filename) || process.cwd());
      const { version } = require(require.resolve("playwright-core/package.json", { paths: [from] }));
      const [major, minor] = version.split(".").map(Number);
      const hooked = major > 1 || minor >= 64;
      if (!hooked) byVideo = true;
      const instrumentation = loaded._instrumentation;
      const head = {
        async runBeforeCreateBrowserContext() {
          instrumentation.removeListener(tail);
          instrumentation.addListener(tail);
        },
      };
      instrumentation.addListener(head);
      instrumentation.addListener(tail);
      const chromium = loaded.chromium;
      const launch = chromium.launch;
      chromium.launch = function (options = {}) {
        const args = [...(options.args || (this._playwright && this._playwright._defaultLaunchOptions && this._playwright._defaultLaunchOptions.args) || [])];
        if (!args.some((a) => a.startsWith("--force-device-scale-factor"))) args.push("--force-device-scale-factor=2");
        const launched = launch.call(this, { ...options, args });
        if (hooked) return launched;
        // Before 1.64 no hook sees a context's options: the test's sit on
        // `_defaultContextOptions`, so the launched browser's newContext adds them.
        return launched.then((browser) => {
          const newContext = browser.newContext;
          browser.newContext = function (own = {}) {
            return newContext.call(this, { ...own, ...adjust({ ...loaded._defaultContextOptions, ...own }) });
          };
          return browser;
        });
      };
    }
    return loaded;
  };
}
