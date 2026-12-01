// simrec.mjs <udid> <out.mp4> — record one of the session's leased simulators,
// on whichever Mac holds it, through afk's Mac service (AFK-695): afk asks
// the lease's Mac to record it, and this prints `zero_epoch_ms=<n>` once the
// Mac says the recording has started: the file's t = 0. SIGINT or SIGTERM
// stops it, waits for the clip to arrive from the Mac into out.mp4, then
// prints `exit 0`. Where no clip came back, it exits 2 and says why.
//
// afk restarting while it records, or while the clip comes back, loses
// neither (AFK-928): the lease's Mac keeps the recording, and the stop is
// sent again until afk answers, for up to five minutes. So is a stop afk
// answers 503 because the lease's Mac is still finishing or sending the take
// (AFK-8181), which it keeps for the next. A clip afk fetched from the Mac
// again prints `refetched` before `exit 0`.
//
// simrec.mjs which [<udid>] — the lease that udid is, or the session's newest,
// as JSON: { lease, udid, name, scale }. Only a lease of the session's is
// recorded: a simulator is leased with open_simulator, never booted here.
//
// The file is portrait whatever the device's orientation, and has a variable
// frame rate, written only on change, so it ends at the last change; the clip
// holds that frame. So, once stopped, it also prints `orientation=<n> at=<epoch
// ms>` for the screen's interface orientation as recording began and at every
// turn after (AFK-677), which the lease's Mac read from the device's log and
// afk hands back with the clip; n is UIKit's UIInterfaceOrientation (1
// portrait, 2 upside down, 3 landscapeRight, 4 landscapeLeft). A Mac whose
// agent predates that says none, and the clip plays as recorded.
//
// Interrupted while afk is still starting it (AFK-956), it waits for the
// start's answer and stops it at once, keeping what it made, so no recording
// is left running on the lease; one that was left anyway, its recorder killed
// outright, is replaced by the next recording of that lease.
//
// The token is the session's own, the one afk puts in its git config for
// afk's remote, as afk's mac.mjs reads it; the URL is AFK_URL.
import { execFileSync } from "node:child_process";
import { createWriteStream, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const afk = (process.env.AFK_URL || "").replace(/\/$/, "");

function fail(message) {
  console.error(`simrec: ${message}`);
  process.exit(2);
}

function token() {
  let lines = "";
  try {
    lines = execFileSync("git", ["config", "--get-regexp", "^http\\..*/git/\\.extraheader$"], { encoding: "utf8" });
  } catch {
    return null;
  }
  for (const line of lines.split("\n")) {
    const m = line.match(/^http\.(\S+)\/git\/\.extraheader Authorization: Bearer (\S+)$/i);
    if (m && (!afk || m[1].replace(/\/$/, "") === afk)) return m[2];
  }
  return null;
}

async function call(method, path) {
  const t = token();
  if (!afk || !t) fail("this is not an afk session: no AFK_URL, or no session token in its git config");
  return fetch(`${afk}${path}`, { method, headers: { authorization: `Bearer ${t}` } });
}

async function json(res) {
  const text = await res.text();
  let out;
  try {
    out = JSON.parse(text);
  } catch {
    fail(`afk answered ${res.status}, not JSON: ${text.slice(0, 200)}`);
  }
  if (!res.ok) fail(`refused (${res.status}): ${out.error ?? text.slice(0, 300)}`);
  return out;
}

/** The session's lease with this udid, or its newest where none is named. */
async function leaseOf(udid) {
  const { jobs } = await json(await call("GET", "/api/macs/jobs"));
  const leases = jobs.filter((j) => j.kind === "simulator" && j.state === "leased" && j.result?.udid);
  if (udid === "booted") fail("a simulator is recorded by its lease's udid, not as booted: lease one with open_simulator");
  const want = udid ? udid.toUpperCase() : null;
  const lease = want ? leases.find((j) => j.result.udid.toUpperCase() === want) : leases.at(-1);
  if (!lease) {
    fail(
      want
        ? `no simulator lease of this session's has udid ${udid} (it has ${leases.map((j) => j.result.udid).join(", ") || "none"}): lease one with open_simulator`
        : "this session has no simulator leased: lease one with open_simulator",
    );
  }
  return { lease: lease.job, udid: lease.result.udid, name: lease.result.name ?? null, scale: lease.result.scale ?? null };
}

const [first, out] = process.argv.slice(2);
if (first === "which") {
  console.log(JSON.stringify(await leaseOf(out)));
  process.exit(0);
}
if (!first || !out) fail("usage: simrec.mjs <udid> <out.mp4> | simrec.mjs which [<udid>]");

const { lease } = await leaseOf(first);
// Listening before the start is sent (AFK-956): an interrupt while afk starts
// it is held until afk answers, then stops it, rather than exiting with the
// lease's Mac recording and nobody to stop it.
let recording = null;
let interrupted = false;
for (const s of ["SIGINT", "SIGTERM"]) {
  process.on(s, () => {
    if (recording) void stop();
    else if (!interrupted) {
      interrupted = true;
      console.error("simrec: interrupted while the recording starts; stopping it once it has");
    }
  });
}
({ recording } = await json(await call("POST", `/api/macs/jobs/${lease}/recordings`)));
console.log(`zero_epoch_ms=${Date.now()}`);

/** How long a stop is sent again while afk is away (AFK-928): an install's restart, with room. */
const STOP_RETRY_MS = 5 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const until = Date.now() + STOP_RETRY_MS;
  for (;;) {
    // afk restarting refuses the connection, or answers 5xx while it boots, or
    // breaks the clip off: its Mac keeps the recording, so ask again.
    let res;
    try {
      res = await call("POST", `/api/macs/jobs/${lease}/recordings/${recording}/stop`);
    } catch (e) {
      const why = `afk could not be reached to stop the recording: ${e.cause?.code ?? e.message}`;
      if (Date.now() > until) fail(`${why}, for ${STOP_RETRY_MS / 60_000} minutes, so its clip is lost`);
      console.error(`simrec: ${why}; asking again`);
      await sleep(3000);
      continue;
    }
    if (res.status >= 500 && Date.now() < until) {
      console.error(`simrec: afk answered ${res.status} to the stop; asking again`);
      await sleep(3000);
      continue;
    }
    if (!res.ok) await json(res);
    try {
      await pipeline(Readable.fromWeb(res.body), createWriteStream(out));
    } catch (e) {
      if (Date.now() > until) {
        // Never a short file read as a clip.
        rmSync(out, { force: true });
        fail(`the clip did not arrive whole: ${e.message}`);
      }
      console.error(`simrec: the clip did not arrive whole (${e.message}); asking again`);
      await sleep(3000);
      continue;
    }
    let turns = [];
    try {
      turns = JSON.parse(res.headers.get("x-afk-turns") || "[]");
    } catch {
      // none read
    }
    for (const t of Array.isArray(turns) ? turns : []) {
      if (Number.isInteger(t?.orientation) && Number.isFinite(t?.at)) console.log(`orientation=${t.orientation} at=${t.at}`);
    }
    if (res.headers.get("x-afk-refetched")) console.log("refetched: afk had lost this recording, restarting, and fetched its clip from the lease's Mac again");
    console.log("exit", 0);
    process.exit(0);
  }
}
if (interrupted) await stop();
// Held open until stopped.
setInterval(() => {}, 1 << 30);
