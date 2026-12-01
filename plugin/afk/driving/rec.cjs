/*
 * afk's recording helper (AFK-543): what a rehearsal calls to set up,
 * record, step and stop every surface of a journey, one call per action.
 *
 * Loaded as the product manager's Playwright server's init-page
 * (`playwright.json`) beside `pace.cjs`, so it runs in the MCP's own Node
 * process, where `browser_run_code_unsafe` cannot `require` anything. It
 * puts `afk` on Page's shared prototype, and every run_code reaches it as
 * `page.afk`. State lives here, in the process, across calls, so a surface
 * is found by its name rather than by searching `browser().contexts()`.
 *
 * AFK-519's measurement of a 20.5 min recorded rehearsal: ~4 min building
 * each surface's context by hand, ~20 run_code calls of 15–30 s that each
 * re-found their page, and a stop order kept only in prose. The probe's
 * rules (AFK-517) live in this code instead:
 *  - a web surface is a context of its own at the viewport it is given
 *    (refused without one: a narrower one flips a page into its phone
 *    layout), deviceScaleFactor 2, the screencast at the largest size the
 *    clip ever draws it at, up to twice the viewport (AFK-1411), and the
 *    drive cursor added by hand, since the config's init scripts
 *    reach only the MCP's default context; exactly one page per surface,
 *    since two pages of one screen both make its sound;
 *  - sound is `aptap.mjs` on this process's Chrome, which is our child;
 *  - a simulator is one of the session's leases, recorded on whichever Mac
 *    holds it through afk's Mac service (`simrec.mjs`, AFK-695), its t = 0
 *    when that Mac says the recording started, and its screen scale the one
 *    the lease reports (AFK-553);
 *  - `stop` waits until the composer's tail (the last mark + 4 s) before
 *    stopping anything, so a stop batched with the last step cannot cut it
 *    short (the probe's run 2), then stops the screencasts and SIGINTs the
 *    simulators and the tap all at once, and waits for them within the
 *    tool call's bound: one still writing its file is handed back as
 *    `pending`, and the next stop() waits on it again (AFK-1388);
 *  - a simulator whose clip never arrived is handed back as `missing`, with
 *    simrec's reason, never as a path to nothing (AFK-894). afk restarting
 *    while it records no longer takes the recording with it (AFK-928): its
 *    Mac keeps it, simrec asks again for up to five minutes, and `stop`
 *    names each clip fetched again so under `refetched`.
 *
 * A till step driven over Bash marks itself with `mark.mjs`, into the same
 * directory, so `stop` hands back every mark whichever process took it.
 */
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HERE = __dirname;
const CURSOR = path.join(HERE, "cursor.js");
const TAIL_MS = 4000; // the clip's tail after the last mark
const SCREENCAST_LAG_MS = 35; // the file's first frame precedes start() by this (AFK-517)
// A step's act fails as that step past this (AFK-597): steps run 15–30 s
// (AFK-519), and the server's own 5 min bound on the whole call would fail
// it as nothing in particular, after most of a rehearsal's budget.
const STEP_MS = 90000;
// How long stop() waits on the recorders in one call (AFK-1388), inside the
// same 5 min bound with the clip's tail and a margin. A screencast's encoder
// can fall minutes behind on a busy machine and flush only at stop (a
// 2560×1600 one is VP8 at 11× Playwright's base pixel rate on at most 3
// threads); a simulator's clip can take six minutes to come back (AFK-928).
const STOP_MS = 240000;
// The composed clip's frame (`src/lib/clip-layout.ts`, which
// rec-size.test.ts holds these to).
const FRAME_W = 1920;
const FRAME_H = 1080;
const MARGIN = 24;
const LABEL = 40;

/**
 * A web surface's screencast size (AFK-1411): about the largest the clip
 * ever draws it at, which is where it fits the frame alone, rather than 2×.
 * The page still renders at deviceScaleFactor 2 and Chrome scales each frame
 * down. A 1280×800 surface is drawn at 1587×992 at most, so its old
 * 2560×1600 screencast carried 2.6× the pixels any clip showed, and they
 * cost memory: playwright-core writes every frame to ffmpeg's stdin with no
 * backpressure, so a lagging encoder's backlog sits in this process. Six
 * 30-minute drives at 2× at once on the M5 held up to 1.45 GB of frames
 * each and still had 1.24 GB unwritten after 24 min of stop(). Six at
 * 1600×1000, on a busier machine, peaked at 195 MB and stopped in 3 s.
 *
 * Chrome fits each frame inside the size asked for and floors it, and
 * Playwright pads any shortfall in gray, so the size keeps the viewport's
 * proportions exactly, both sides even: the smallest such size at or past
 * that fit, unless it is more pixels than the frame's own box, then the
 * largest below it (a 1366×768 surface at 1×), and 2× where neither exists.
 */
function screencastSize({ width: w, height: h }) {
  const boxW = FRAME_W - 2 * MARGIN;
  const boxH = FRAME_H - 2 * MARGIN - LABEL;
  const fit = Math.min(2, boxW / w, boxH / h);
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const g = gcd(w, h);
  const [uw, uh] = [w / g, h / g];
  const step = uw % 2 || uh % 2 ? 2 : 1; // both sides even
  const at = (n) => ({ width: uw * n, height: uh * n, scale: (uw * n) / w });
  const up = Math.ceil((w * fit) / uw / step) * step;
  if (uw * up <= 2 * w && uw * up * uh * up <= boxW * boxH) return at(up);
  const down = Math.floor((w * fit) / uw / step) * step;
  return down >= step ? at(down) : at(2 * g);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The one recording in progress in this process: one rehearsal at a time. */
let rec = null;

function need(cond, message) {
  if (!cond) throw new Error(`afk: ${message}`);
}

function current() {
  need(rec, "call page.afk.begin() first");
  return rec;
}

function readMarks(r) {
  const file = path.join(r.dir, "marks.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function mark(r, step) {
  need(Number.isInteger(step) && step >= 1, `a step is a whole number from 1, not ${step}`);
  const at = Date.now();
  fs.appendFileSync(path.join(r.dir, "marks.jsonl"), JSON.stringify({ step, at }) + "\n");
  return at;
}

/**
 * Start a helper script as a child of this process, resolving once a line
 * matching `ready` arrives; rejects if it exits first, with what it said.
 */
function startChild(args, ready, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const child = { proc, out, exited: null };
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(value);
    };
    const onLine = (l) => {
      out.push(l);
      const m = l.match(ready);
      if (m) finish(null, { child, match: m });
    };
    let buf = "";
    const feed = (d) => {
      buf += String(d);
      const lines = buf.split("\n");
      buf = lines.pop();
      lines.filter((l) => l.trim()).forEach(onLine);
    };
    proc.stdout.on("data", feed);
    proc.stderr.on("data", feed);
    child.exit = new Promise((res) => {
      proc.on("exit", (code, signal) => {
        if (buf.trim()) onLine(buf);
        child.exited = { code, signal };
        finish(new Error(`${path.basename(args[0])} exited ${code ?? signal}: ${out.join(" | ").slice(-600)}`));
        res(child.exited);
      });
    });
    const timer = setTimeout(() => {
      proc.kill("SIGINT");
      finish(new Error(`${path.basename(args[0])} did not start within ${timeoutMs / 1000} s: ${out.join(" | ").slice(-600)}`));
    }, timeoutMs);
  });
}

async function stopChild(child, timeoutMs = 30000) {
  if (!child || child.exited) return;
  child.proc.kill("SIGINT");
  const t = sleep(timeoutMs).then(() => "timeout");
  if ((await Promise.race([child.exit, t])) === "timeout") {
    child.proc.kill("SIGKILL");
    throw new Error(`afk: ${child.proc.spawnargs[1]} did not finish within ${timeoutMs / 1000} s of SIGINT`);
  }
}

/** Stop every recorder at once, rules aside. */
async function halt(r) {
  for (const s of r.surfaces.values()) {
    if (s.kind === "web" && s.recording) await s.page.screencast.stop().catch(() => {});
    if (s.kind === "web") s.recording = false;
    else await stopChild(s.child, 10000).catch(() => {});
  }
  await stopChild(r.tap, 10000).catch(() => {});
  r.started = false;
}

/** Stop and close whatever an earlier rehearsal left. */
async function discard(r) {
  if (!r) return;
  await halt(r);
  for (const s of r.surfaces.values()) if (s.kind === "web") await s.ctx.close().catch(() => {});
}

/**
 * The session's lease a simulator surface records: the one with this udid,
 * or its newest where none is named, with its screen's pixels per point
 * (AFK-553), which its Mac reports. Anything but a lease is refused, naming
 * open_simulator (AFK-695).
 */
function simLease(udid) {
  let out;
  try {
    out = execFileSync(process.execPath, [path.join(HERE, "simrec.mjs"), "which", ...(udid ? [udid] : [])], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    throw new Error(`afk: ${String(e.stderr || e.message).trim().replace(/^simrec: /, "")}`);
  }
  const lease = JSON.parse(out);
  need(lease.scale > 0, `simulator ${lease.name ?? lease.udid}'s lease reports no screen scale: lease it again with open_simulator`);
  return lease;
}

/** UIInterfaceOrientation as simrec prints it, to the turn that puts that picture upright. */
const TURNS = { 1: "none", 2: "flip", 3: "left", 4: "right" };

/**
 * A simulator's turns (AFK-677): each interface orientation simrec read,
 * from the one the screen had as recording began, as the quarter turn its
 * picture needs. Empty where it never left portrait, or `rotate` fixed it.
 */
function simTurns(s) {
  if (s.kind !== "sim" || s.rotate || !s.child) return [];
  const turns = s.child.out
    .map((l) => l.match(/^orientation=(\d) at=(\d+)/))
    .filter((m) => m && TURNS[m[1]])
    .map((m) => ({ at: Number(m[2]), rotate: TURNS[m[1]] }))
    .sort((a, b) => a.at - b.at);
  return turns.some((t) => t.rotate !== "none") ? turns : [];
}

/** Whether a surface's file is there to attach: something written at its path. */
function written(s) {
  try {
    return fs.statSync(s.path).size > 0;
  } catch {
    return false;
  }
}

/** Why a simulator's clip did not arrive, in simrec's words where it said any. */
function whyLost(s) {
  const said = s.child?.out.filter((l) => /^simrec: /.test(l)).at(-1);
  if (said) return said.replace(/^simrec: /, "");
  const exited = s.child?.exited;
  return exited && exited.code !== 0 ? `simrec exited ${exited.code ?? exited.signal}, and no clip arrived` : "no clip arrived from its Mac";
}

function handBack(r) {
  const recorded = [...r.surfaces.values()].filter((s) => s.zero != null);
  const missing = recorded
    .filter((s) => s.kind === "sim" && !written(s))
    .map((s) => ({ surface: s.name, label: s.label, why: whyLost(s) }));
  const video = recorded
    .filter((s) => !missing.some((m) => m.surface === s.name))
    .map((s) => {
      const turns = simTurns(s);
      return {
        path: s.path,
        label: s.label,
        zero: s.zero,
        ...(s.rotate ? { rotate: s.rotate } : {}),
        ...(turns.length ? { turns } : {}),
        scale: s.scale,
      };
    });
  const wav = r.tap && path.join(r.dir, "audio.wav");
  const audio =
    r.tapZero != null && fs.existsSync(wav) && fs.statSync(wav).size > 4096 ? [{ path: wav, zero: r.tapZero }] : [];
  // A step driven again, as a replay that failed there is repaired (AFK-545),
  // keeps its later mark: the attempt that passed is the one its chapter shows.
  const last = new Map();
  for (const m of readMarks(r).sort((a, b) => a.at - b.at)) last.set(m.step, m);
  const marks = [...last.values()].sort((a, b) => a.at - b.at);
  return { video, ...(audio.length ? { audio } : {}), marks, ...(missing.length ? { missing } : {}) };
}

/**
 * Stop every recorder at once, each in its own time: the screencasts, then
 * SIGINT to each simulator and the tap. `waiting` names what has not yet
 * finished, so a stop() that returns early can say so.
 */
function stopAll(r) {
  const errors = [];
  const waiting = new Map();
  const track = (key, label, work) => {
    waiting.set(key, label);
    return work.catch((e) => errors.push(e.message)).finally(() => waiting.delete(key));
  };
  const jobs = [];
  for (const s of r.surfaces.values()) {
    if (s.kind === "web" && s.recording) {
      jobs.push(track(s.name, s.label, s.page.screencast.stop().then(() => (s.recording = false))));
    }
  }
  // A simulator's clip comes back from its Mac once it has stopped.
  // simrec asks again for five minutes while afk restarts (AFK-928), so it gets six.
  for (const s of r.surfaces.values()) if (s.kind === "sim") jobs.push(track(s.name, s.label, stopChild(s.child, 360000)));
  if (r.tap) jobs.push(track("audio", "the sound tap", stopChild(r.tap)));
  return { errors, waiting, done: Promise.all(jobs) };
}

/** What stop() hands back: the sources once every recorder has finished, `pending` until then. */
function stopped(r) {
  const { errors, waiting } = r.stopping;
  if (waiting.size) {
    return {
      pending: [...waiting].map(([surface, label]) => ({ surface, label })),
      next: "each of these is still writing its file: call await page.afk.stop() again, which waits for them and then hands back video, audio and marks; attach nothing until then",
    };
  }
  const refetched = [...r.surfaces.values()]
    .filter((s) => s.kind === "sim" && written(s) && s.child?.out.some((l) => /^refetched: /.test(l)))
    .map((s) => s.name);
  return { ...handBack(r), ...(refetched.length ? { refetched } : {}), ...(errors.length ? { errors } : {}) };
}

function helper(self) {
  return {
    /**
     * A fresh recording: a new directory for every raw file, and whatever an
     * earlier rehearsal left in this browser stopped and closed. Returns the
     * directory, the command a Bash step marks itself with, and `marker`:
     * the same as a shell function, `afk_mark <step>`, which a saved
     * journey script marks its Bash steps with (AFK-545), since the
     * directory and this release's path change with every recording.
     */
    async begin() {
      await discard(rec);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afk-rec-"));
      rec = { dir, surfaces: new Map(), tap: null, tapZero: null, started: false, stopping: null, lastStepEnd: 0 };
      const markJs = JSON.stringify(path.join(HERE, "mark.mjs"));
      return {
        dir,
        mark: `node ${markJs} ${JSON.stringify(dir)} <step>`,
        marker: `afk_mark() { node ${markJs} ${JSON.stringify(dir)} "$@"; }`,
      };
    },

    /**
     * A web surface: its own context at `viewport` (the device's real one,
     * required) and 2×, the drive cursor, the sign-in carried from `from`
     * (the page this is called on by default; null for none), and one page
     * at `url`. Opening a name again replaces that surface.
     */
    async open(name, { url, viewport, label, from = self } = {}) {
      const r = current();
      need(!r.started, "open every surface before start()");
      need(typeof name === "string" && name, "a surface needs a name");
      need(label, `surface ${name} needs a label, as the clip's strip reads it ("Kitchen screen · iPad")`);
      need(
        viewport && viewport.width > 0 && viewport.height > 0,
        `surface ${name} needs the device's real viewport, { width, height }: a narrower one can switch the page into its phone layout`,
      );
      const old = r.surfaces.get(name);
      if (old?.kind === "web") await old.ctx.close().catch(() => {});
      const source = typeof from === "string" ? r.surfaces.get(from)?.page : from;
      need(from == null || source, `no surface named ${from} to carry the sign-in from`);
      const storageState = source ? await source.context().storageState({ indexedDB: true }) : undefined;
      // The headless browser's default context sends a headed Chrome's agent
      // (AFK-622, `screenConfig`); a new context would say HeadlessChrome.
      const userAgent = await self.evaluate(() => navigator.userAgent).catch(() => undefined);
      const ctx = await self.context().browser().newContext({ viewport, deviceScaleFactor: 2, storageState, userAgent });
      await ctx.addInitScript({ path: CURSOR });
      const page = await ctx.newPage();
      if (url) await page.goto(url);
      const { width, height, scale } = screencastSize(viewport);
      r.surfaces.set(name, {
        kind: "web",
        name,
        label,
        ctx,
        page,
        viewport,
        size: { width, height },
        scale, // the screencast's device pixels per CSS pixel
        path: path.join(r.dir, `${name}.webm`),
      });
      return { surface: name, url: page.url(), viewport };
    },

    /**
     * A simulator surface: one of the session's leases, by its udid, or its
     * newest with none named, recorded on its own Mac by simrec, which reads
     * every turn of its screen as it records (AFK-677), so each stretch plays
     * upright; `rotate` fixes one quarter turn for the whole recording
     * instead. Its screen scale is the lease's.
     */
    sim(name, { udid, label, rotate } = {}) {
      const r = current();
      need(!r.started, "declare every surface before start()");
      need(label, `surface ${name} needs a label, as the clip's strip reads it ("Till · iPhone 16")`);
      need(rotate == null || rotate === "left" || rotate === "right", "rotate is left or right");
      const lease = simLease(udid);
      const scale = lease.scale;
      r.surfaces.set(name, { kind: "sim", name, label, udid: lease.udid, rotate, scale, path: path.join(r.dir, `${name}.mp4`) });
      return { surface: name, udid: lease.udid, scale };
    },

    /** The Playwright page of a web surface, to drive it. */
    page(name) {
      const s = current().surfaces.get(name);
      need(s?.kind === "web", `no web surface named ${name}`);
      return s.page;
    },

    /**
     * Start every recorder: the tap (unless audio is false), each simulator,
     * then each page's screencast, each with its t = 0. Call it just before
     * step 1, once every surface is open and every precondition made. A
     * missing System Audio Recording grant fails here, saying so.
     */
    async start({ audio = true } = {}) {
      const r = current();
      need(!r.started, "already recording");
      need(!r.stopping?.waiting.size, "stop() is still waiting on a recorder: call it again first");
      need(r.surfaces.size, "open or declare a surface first");
      r.started = true;
      r.stopping = null;
      try {
        if (audio) {
          const { child } = await startChild(
            [path.join(HERE, "aptap.mjs"), path.join(r.dir, "audio.wav")],
            /^recording$/,
            180000, // the first use compiles the tap
          ).catch((e) => {
            throw new Error(
              /exited 3/.test(e.message)
                ? "afk: the sound tap is missing its System Audio Recording grant; this fails the journey at its first step"
                : `afk: ${e.message}`,
            );
          });
          r.tap = child;
          const first = (l) => {
            const m = String(l).match(/first_sample_epoch_ms=(\d+)/);
            if (m) r.tapZero = Number(m[1]);
          };
          child.out.forEach(first);
          child.proc.stdout.on("data", (d) => String(d).split("\n").forEach(first));
        }
        for (const s of r.surfaces.values()) {
          if (s.kind !== "sim") continue;
          const { child, match } = await startChild(
            [path.join(HERE, "simrec.mjs"), s.udid, s.path],
            /zero_epoch_ms=(\d+)/,
            90000, // a poll's round trip to the lease's Mac, then simctl's start
          );
          s.child = child;
          s.zero = Number(match[1]);
        }
        for (const s of r.surfaces.values()) {
          if (s.kind !== "web") continue;
          s.zero = Date.now() - SCREENCAST_LAG_MS;
          await s.page.screencast.start({ path: s.path, size: s.size });
          s.recording = true;
        }
      } catch (e) {
        // The surfaces stay open, so start() can be called again once fixed.
        await halt(r);
        r.tap = null;
        r.tapZero = null;
        throw e;
      }
      return { dir: r.dir, recording: [...r.surfaces.keys()], audio: !!r.tap };
    },

    /**
     * One step: marks it as it begins, then runs `act` with every web
     * surface's page by name. Locator actions glide the cursor to their
     * target before acting (pace.cjs). Await the step's visible result
     * inside `act`, so the next step starts after it. An act still running
     * after STEP_MS fails as this step, so replay or repair takes over; it
     * cannot be cancelled, so it may still be acting on the page then.
     */
    async step(n, act) {
      const r = current();
      need(r.started, "call start() before step 1");
      mark(r, n);
      const pages = Object.fromEntries(
        [...r.surfaces.values()].filter((s) => s.kind === "web").map((s) => [s.name, s.page]),
      );
      let timer;
      const stuck = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`afk: step ${n} did not finish within ${STEP_MS / 1000} s; it failed as step ${n}`)),
          STEP_MS,
        );
      });
      try {
        return act ? await Promise.race([act(pages), stuck]) : null;
      } finally {
        clearTimeout(timer);
        r.lastStepEnd = Date.now();
      }
    },

    /** Mark a step driven some other way, as it begins. */
    mark(n) {
      return { step: n, at: mark(current(), n) };
    },

    /**
     * Stop every recorder, never early: waits until the last mark + 4 s (the
     * clip's tail) and a second past the last step, then stops the
     * screencasts, the simulators and the tap all at once, and waits on them
     * for up to STOP_MS. Returns the recording's video, audio and marks,
     * and `missing`: each simulator whose clip never arrived, with why, left
     * out of video. Where a recorder is still writing its file by then, it
     * returns `pending` instead, naming it, and no sources: the recorders
     * carry on, and calling stop() again waits on them once more (AFK-1388).
     */
    async stop() {
      const r = current();
      const deadline = Date.now() + STOP_MS;
      if (!r.stopping) {
        need(r.started, "nothing is recording");
        const marks = readMarks(r);
        const lastMark = Math.max(0, ...marks.map((m) => m.at));
        const wait = Math.max(lastMark + TAIL_MS, r.lastStepEnd + 1000) - Date.now();
        if (wait > 0) await sleep(wait);
        r.stopping = stopAll(r);
        r.started = false;
      }
      let timer;
      const bound = new Promise((res) => (timer = setTimeout(res, Math.max(0, deadline - Date.now()))));
      await Promise.race([r.stopping.done, bound]).finally(() => clearTimeout(timer));
      return stopped(r);
    },

    /** The recording's sources again, after stop(), or what it is still waiting on. */
    sources() {
      const r = current();
      return r.stopping ? stopped(r) : handBack(r);
    },

    /** Stop everything at once, rules aside, and close the surfaces: a failed journey. */
    async abort() {
      await discard(rec);
      rec = null;
      return "stopped";
    },

    /** Close every web surface's context once the teardown is done. */
    async close() {
      const r = current();
      need(!r.started, "stop() first");
      need(!r.stopping?.waiting.size, "stop() is still waiting on a recorder: call it again first");
      for (const s of r.surfaces.values()) if (s.kind === "web") await s.ctx.close().catch(() => {});
      return "closed";
    },
  };
}

module.exports.screencastSize = screencastSize;

module.exports.default = async function rec({ page }) {
  const proto = Object.getPrototypeOf(page);
  if (Object.prototype.hasOwnProperty.call(proto, "afk")) return;
  Object.defineProperty(proto, "afk", {
    configurable: true,
    get() {
      return helper(this);
    },
  });
};
