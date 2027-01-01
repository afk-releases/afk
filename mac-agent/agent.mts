/**
 * The Mac service's agent (AFK-646, P18 of AFK-634's plan): one per Mac,
 * a LaunchAgent that `scripts/setup-mac.sh --join` installs. It connects out
 * to afk's coordinator, says what its Mac has (Xcode versions, runtimes,
 * device types, the devices it may clone), and runs what it is handed:
 *
 * - **builds and tests at a commit,** fetched from afk's own remote into a
 *   cache here, checked out per build slot, with DerivedData kept warm per
 *   slot and repo; a build hands back its scheme's own app, a test keeps its
 *   result bundle and gives its runner the environment it was asked for;
 * - **simulator leases,** each a device in a private set, booted with no
 *   Simulator.app, its idb-companion on a Unix socket only this Mac's user
 *   can reach (AFK-681), which afk reaches through a tunnel this agent dials
 *   out to afk's side port, as it does the device's web inspector and, for a
 *   lease that asks, an Appium bound to it (AFK-695); its picture streamed
 *   there too while someone watches;
 * - **files sent and received** over that same side port (AFK-695): a
 *   build's app, a test's result bundle, the Xcode's lib_TestingInterop, and
 *   an app arriving for a lease, installed on it;
 * - **recordings** of a lease's screen, made on its Mac and sent back over
 *   that side port when they stop (AFK-695), for a rehearsal's clip;
 * - **prints** on the printers on its network (AFK-644), which it finds at
 *   each hello with the tills paired with it: through CUPS (`lp`) for a
 *   printer CUPS offers driverless, or as raw bytes on a printer's socket.
 *
 * One file, node's own modules only, erasable TypeScript, so the coordinator
 * can serve it and node runs it as it is (≥ 22.18). It replaces itself when
 * the coordinator's is newer and it is idle, and exits for launchd to start
 * the new one.
 *
 * Its token is the Mac's, kept in the login Keychain (service afk-mac-agent,
 * account the coordinator's URL), read here and never written to a log or a
 * command line.
 *
 * Joined to a hub (AFK-1931), it also holds the door's client certificate for
 * the machines hostname, 48 h long, in one file with its key, mode 600 in
 * `$AFK_HOME/mac-agent/door/`: every request, websocket and git fetch it makes
 * carries it, and it renews it with the one it holds once a third of its life
 * is left. A Mac offline past its lapse joins again with a new code.
 */
import { constants as bufferConstants } from "node:buffer";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes, X509Certificate, type KeyObject } from "node:crypto";
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, createReadStream, createWriteStream } from "node:fs";
import { createSocket } from "node:dgram";
import { connect, createServer, isIP, type Socket } from "node:net";
import { lookup } from "node:dns/promises";
import { Duplex, Readable } from "node:stream";
import { availableParallelism, constants as osConstants, homedir, hostname, networkInterfaces, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
// The hub's declarations of what it sends and reads (AFK-1096): erased by
// node's type stripping, so the one file afk serves still runs on its own.
// The Mac agent's checks read what this imports, and declare src/lib/ among
// their paths for it: an import from elsewhere in src/ fails `reach`
// (.afk/checks.yaml, AFK-2436).
import type {
  BuildSpec,
  EnvAgentSpec,
  LeaseSpec,
  MacAction,
  MacCommand,
  MacDialBack,
  MacHello,
  MacHelloAnswer,
  MacNetworkDevice,
  MacPoll,
  MacRunJob,
  MacTasks,
  SIM_OPS as HUB_SIM_OPS,
} from "../src/lib/mac-service/types.ts";
// The root helper's protocol (AFK-2014), declared beside it and erased here too.
import type { HelperRequest, LeaseUser, VmFence } from "./helper.mts";
// The VM runner's protocol (AFK-1682), declared beside it and erased here too.
import type { VmEgressReport, VmHello, VmImage, VmJob, VmRequest } from "./vm-runner.mts";

/**
 * How much output one child this process runs may hand back (AFK-8990): a
 * twelfth of its own heap, which Node sizes from the memory the process may
 * use, and never past the longest string V8 makes. The hub's server works
 * its own out with the same formula (src/lib/child-output.ts says why a
 * twelfth, and what it leaves uncovered), and mac-agent/child-output.test.ts runs this copy
 * against it.
 */
export function childOutputBytes(heapLimit: number): number {
  return Math.min(bufferConstants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/** Words ahead of a child's error where its output passed {@link CHILD_OUTPUT_BYTES}; none for any other error. */
export function overrunOf(err: unknown): string {
  return (err as { code?: unknown } | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: ` : "";
}

// ---------------------------------------------------------------------------
// Pure parts, held by mac-agent/agent.test.ts.

// A certificate request for the hub's door (AFK-1931), written by hand as the
// cell agent's is: node signs, but has no CSR writer.
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}

const OID_CN = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
const OID_ECDSA_SHA256 = Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);

/** A PKCS#10 request for `CN=<cn>`, signed with this P-256 key. */
export function certificateRequest(key: KeyObject, cn: string): string {
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  const name = der(0x30, der(0x31, der(0x30, OID_CN, der(0x0c, Buffer.from(cn, "utf8")))));
  const info = der(0x30, Buffer.from([0x02, 0x01, 0x00]), name, spki, Buffer.from([0xa0, 0x00]));
  const signature = createSign("SHA256").update(info).sign(key);
  const csr = der(0x30, info, der(0x30, OID_ECDSA_SHA256), der(0x03, Buffer.from([0x00]), signature));
  const b64 = csr.toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE REQUEST-----\n${b64}${b64.endsWith("\n") ? "" : "\n"}-----END CERTIFICATE REQUEST-----\n`;
}

/** The common name the door's certificate for this Mac carries: the hub signs no other. */
export function macCommonName(macId: string): string {
  return `afk-mac:${macId}`;
}

/**
 * Where the Mac's door certificate is (AFK-1931): one PEM holding its key and
 * then its certificate, mode 600, in a mode-700 directory, so a renewal
 * replaces both with one rename and never leaves a key beside the wrong
 * certificate. node, git and curl each read both from the one file.
 */
export interface DoorFiles {
  dir: string;
  pem: string;
}

export function doorFiles(dir: string): DoorFiles {
  return { dir, pem: path.join(dir, "identity.pem") };
}

/** When a certificate is renewed, as a cell's is: once a third of its life is left. */
export function renewDue(validFrom: string, validTo: string, now = Date.now()): "ok" | "renew" | "lapsed" {
  const from = Date.parse(validFrom);
  const to = Date.parse(validTo);
  if (now >= to) return "lapsed";
  return now >= to - (to - from) / 3 ? "renew" : "ok";
}

/** idb-companion's release afk runs, and the sha256 `facebook/fb/idb-companion` pins for it. setup-mac.sh pins the same. */
export const IDB_COMPANION_VERSION = "1.6.6";
export const IDB_COMPANION_SHA256 = "ff580d1a533a0e2cdc3fdad4a98820b7e64a0f6ff84ae0e66d7758c7b82e1d54";
const IDB_COMPANION_URL = `https://github.com/facebook/idb/releases/download/v${IDB_COMPANION_VERSION}/idb-companion.macos-arm64.tar.gz`;

/**
 * The ffmpeg a simulator journey's recording is composed with inside its
 * job (AFK-3651): Martin Riedl's static macOS arm64 release build of it,
 * build 1789931890 (its versions.txt lists what it was built from), pinned
 * by the sum its build server publishes. setup-mac-host.sh pins the same,
 * root's in /opt/afk, and it only ever runs as the job's own user.
 */
export const FFMPEG_VERSION = "9.0.2";
export const FFMPEG_SHA256 = "c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924";
const FFMPEG_URL = `https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_${FFMPEG_VERSION}/ffmpeg.zip`;
/** Its ffprobe, from the same build, beside it: the composer reads each clip's length with it (AFK-3514). */
export const FFPROBE_SHA256 = "fcbe839537485eaee7a7a8bc5cbc0f90d53617e80943e8a5b2e31cb851197ea6";
const FFPROBE_URL = `https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_${FFMPEG_VERSION}/ffprobe.zip`;
/** The sharp that draws a recording's labels in its job (AFK-3651): afk's own, as its lockfile pins it (wire.test.ts holds them equal). */
export const SHARP_VERSION = "0.35.5";

/** A device as `simctl list devices -j` names it. */
export interface Device {
  udid: string;
  name: string;
  state: string;
  deviceTypeIdentifier?: string;
  isAvailable?: boolean;
}

export function parseDevices(json: string): Device[] {
  const parsed = JSON.parse(json) as { devices?: Record<string, Device[]> };
  return Object.values(parsed.devices ?? {}).flat();
}

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/**
 * The default-set device `from` names, by udid or by name, or why it cannot
 * be cloned: a name two devices share, a device that is booted (`simctl
 * clone` refuses one: "Unable to clone device in current state: Booted").
 */
export function pickSource(devices: Device[], from: string): Device | string {
  const want = from.trim();
  const found = UDID.test(want)
    ? devices.filter((d) => d.udid.toUpperCase() === want.toUpperCase())
    : devices.filter((d) => d.name === want);
  if (found.length === 0) return `no simulator on this Mac is named or has udid "${want}"`;
  if (found.length > 1) {
    return `${found.length} simulators are named "${want}": name one by udid (${found.map((d) => d.udid).join(", ")})`;
  }
  const d = found[0];
  if (d.state !== "Shutdown") {
    return `${d.name} (${d.udid}) is ${d.state.toLowerCase()}, and a device is cloned only while it is shut down; name another device`;
  }
  return d;
}

/**
 * What a test's result bundle says, from `xcresulttool get test-results
 * summary` (AFK-695): its result, its counts and its first failures, each
 * cut short, so a job's answer stays small. Null where it says nothing.
 */
export function testSummary(json: string): Record<string, unknown> | null {
  let s: Record<string, unknown>;
  try {
    s = JSON.parse(json);
  } catch {
    return null;
  }
  if (!s || typeof s.result !== "string") return null;
  const failures = Array.isArray(s.testFailures) ? (s.testFailures as Record<string, unknown>[]) : [];
  return {
    result: s.result,
    totalTestCount: s.totalTestCount ?? null,
    passedTests: s.passedTests ?? null,
    failedTests: s.failedTests ?? null,
    skippedTests: s.skippedTests ?? null,
    failures: failures.slice(0, 20).map((f) => ({
      test: String(f.testName ?? f.testIdentifierString ?? ""),
      target: f.targetName ?? null,
      failure: String(f.failureText ?? "").slice(0, 500),
    })),
  };
}

/**
 * How many readings of a kind its slots wait for before they rest on them
 * (AFK-9846): fewer, and the stand-in below counts instead. It guards against
 * one small job, a fixture's, offering slots a real app's build then
 * overruns; five is the fewest that has seen more than one repo's jobs on a
 * Mac that runs a few products. It refuses and holds no job, so it is no
 * setting (rule 2.47).
 */
export const PEAKS_BEFORE_DERIVED = 5;
/**
 * How many readings of each kind a Mac keeps, newest last (AFK-9846). The
 * highest of them counts, so it is how long one heavy job holds the slots
 * down: fifty is some days of a Mac's builds, so an app that stopped building
 * here stops counting within a week or so, and a JSON file of three such
 * lists stays a few kilobytes. It refuses and holds no job (rule 2.47).
 */
export const PEAKS_KEPT = 50;
/**
 * What a build and a lease stand at until a kind has its readings: the 24 GB
 * and 12 GB a Mac offered a slot per before AFK-9846, read from no job.
 */
export const STAND_IN_MIB = { build: 24 * 1024, sim: 12 * 1024 } as const;

/** A Mac's own readings, in MiB (AFK-9846): each build's or test's high-water, each lease's, and the memory in use with no job running. */
export interface MemoryPeaks {
  build: number[];
  sim: number[];
  idle: number[];
}

/** A Mac's slots, and for each kind whether its count is derived and from how many readings. */
export interface Slots {
  builds: number;
  sims: number;
  said: string;
}

/**
 * The slots a Mac offers by its memory and its own readings (AFK-9846). What
 * the Mac holds with no job running (the highest of its idle readings) comes
 * off its memory, and each kind gets half of what is left, so builds and
 * leases all running at once still fit: builds are that half over the
 * highest of the last {@link PEAKS_KEPT} builds' and tests' high-waters,
 * simulators that half over the highest lease's, at least one of each. On a
 * VM host a build's reading is its VM's memory size, which the host keeps
 * once touched. A kind with fewer than {@link PEAKS_BEFORE_DERIVED} readings
 * stands at {@link STAND_IN_MIB}, which no reading backs, and `said` names it
 * so. A job past the slots queues in the coordinator rather than the Mac
 * swapping. They are the defaults of the installation's setting, a Mac's
 * `--build-slots` and `--sim-slots` (`AFK_MAC_BUILD_SLOTS`,
 * `AFK_MAC_SIM_SLOTS`), which take precedence over them.
 */
export function slotsFor(memoryMib: number, peaks: MemoryPeaks = { build: [], sim: [], idle: [] }): Slots {
  const idle = peaks.idle.length ? Math.max(...peaks.idle) : 0;
  const half = Math.max(0, memoryMib - idle) / 2;
  const one = (readings: number[], standIn: number, name: string) => {
    const derived = readings.length >= PEAKS_BEFORE_DERIVED;
    const per = derived ? Math.max(...readings) : standIn;
    const count = Math.max(1, Math.floor(half / Math.max(per, 1)));
    const why = derived ? `derived from ${readings.length} readings, the highest ${Math.round(per)} MiB` : `unread, ${readings.length} of ${PEAKS_BEFORE_DERIVED} readings, standing at ${standIn} MiB`;
    return { count, said: `${count} ${name} (${why})` };
  };
  const b = one(peaks.build, STAND_IN_MIB.build, "builds");
  const s = one(peaks.sim, STAND_IN_MIB.sim, "simulators");
  return { builds: b.count, sims: s.count, said: `${b.said}, ${s.said}, from ${Math.round(memoryMib)} MiB less ${Math.round(idle)} MiB idle` };
}

/** Readings as a file holds them: anything that isn't a list of finite numbers at or above 0 reads as none. */
export function readPeaks(text: string | null): MemoryPeaks {
  let v: Partial<Record<keyof MemoryPeaks, unknown>> = {};
  try {
    v = text ? (JSON.parse(text) as typeof v) : {};
  } catch {
    // Nothing read yet.
  }
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0).slice(-PEAKS_KEPT) : []);
  return { build: list(v?.build), sim: list(v?.sim), idle: list(v?.idle) };
}

/** One more reading of a kind, the oldest past {@link PEAKS_KEPT} dropped. */
export function withPeak(peaks: MemoryPeaks, kind: keyof MemoryPeaks, mib: number): MemoryPeaks {
  return { ...peaks, [kind]: [...peaks[kind], mib].slice(-PEAKS_KEPT) };
}

/**
 * A process and its memory footprint in KiB, from `top -l 1 -stats
 * pid,ppid,uid,mem` (AFK-9846): what macOS's `phys_footprint` counts, its
 * own dirty and compressed pages, as Activity Monitor's Memory column does.
 * `ps`'s resident size counts every shared page in each process that maps
 * it, the simulator runtime's shared cache among them, so a booted iPhone's
 * 237 processes read 22,905 MiB resident in an 8 GiB VM, and 3,504 MiB
 * by footprint.
 */
export interface ProcRow {
  pid: number;
  ppid: number;
  uid: number;
  kib: number;
}

const TOP_UNITS: Record<string, number> = { B: 1 / 1024, K: 1, M: 1024, G: 1024 ** 2, T: 1024 ** 3 };

export function parseTop(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)([BKMGT])[+-]?\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), kib: Number(m[4]) * TOP_UNITS[m[5]] });
  }
  return rows;
}

/** The footprint in KiB of every process of a uid. */
export function uidMemory(rows: ProcRow[], uid: number): number {
  return rows.reduce((n, r) => (r.uid === uid ? n + r.kib : n), 0);
}

/** The footprint in KiB of some processes and everything under them. */
export function treeMemory(rows: ProcRow[], roots: number[]): number {
  const kids = new Map<number, ProcRow[]>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const seen = new Set<number>();
  const todo = roots.filter((p) => byPid.has(p));
  let n = 0;
  while (todo.length) {
    const pid = todo.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    n += byPid.get(pid)!.kib;
    for (const k of kids.get(pid) ?? []) todo.push(k.pid);
  }
  return n;
}

/**
 * The memory macOS holds in use, in KiB, from `vm_stat`: wired, anonymous and
 * compressed pages, as Activity Monitor's Memory Used counts them, so the
 * file cache it would give back is left out. Null where it can't be read.
 */
export function vmStatInUse(text: string): number | null {
  const page = /page size of (\d+) bytes/.exec(text);
  const pages = (label: string) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const wired = pages("Pages wired down");
  const anonymous = pages("Anonymous pages");
  const compressed = pages("Pages occupied by compressor");
  if (!page || wired === null || anonymous === null || compressed === null) return null;
  return ((wired + anonymous + compressed) * Number(page[1])) / 1024;
}

/**
 * How often a job's memory is read (AFK-9846). macOS keeps no high-water of
 * a process tree, so a peak shorter than this, a link's or a simulator's
 * boot, can fall between two readings: a second is about as long as one
 * sample of `top` takes, so readings run back to back and cost one process
 * at a time.
 */
export const MEMORY_EVERY_MS = 1_000;

/** A job's memory, read every {@link MEMORY_EVERY_MS} while it runs, and the highest reading kept, in KiB. */
export class MemoryWatch {
  peakKib: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private reading = false;
  private readonly read: () => Promise<number | null>;

  constructor(read: () => Promise<number | null>) {
    this.read = read;
  }

  /** Read now, and every `everyMs` until finished. */
  start(everyMs = MEMORY_EVERY_MS): this {
    this.timer ??= setInterval(() => void this.once(), everyMs);
    void this.once();
    return this;
  }

  /** One reading, unless the last is still being read. */
  async once(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      const kib = await this.read().catch(() => null);
      if (kib !== null && Number.isFinite(kib)) this.peakKib = Math.max(this.peakKib ?? 0, kib);
    } finally {
      this.reading = false;
    }
  }

  /** Read a last time and stopped: its high-water in MiB, or null where nothing was read. */
  async finish(): Promise<number | null> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.reading) await new Promise((r) => setTimeout(r, 10));
    await this.once();
    return this.peakKib === null ? null : Math.round(this.peakKib / 1024);
  }
}

/** "26.3" matches "26.3", "26.3.1" and, asked for "26", any 26.x. */
export function versionMatches(have: string, want: string): boolean {
  const h = have.split(".").filter(Boolean);
  const w = want.trim().split(".").filter(Boolean);
  return w.every((part, i) => h[i] === part || (h[i] === undefined && part === "0"));
}

export interface Xcode {
  version: string;
  build?: string;
  path: string;
  selected: boolean;
}

/** The Xcode a job runs with: the one it needs, else the selected one, else the newest. */
export function xcodeFor(xcodes: Xcode[], want: string | undefined): Xcode | null {
  if (want) return xcodes.find((x) => versionMatches(x.version, want)) ?? null;
  return xcodes.find((x) => x.selected) ?? [...xcodes].sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0] ?? null;
}

/** Newest first, by version. */
const newestFirst = (a: string, b: string): number => b.localeCompare(a, undefined, { numeric: true });
const majorOf = (version: string): string => version.split(".")[0];

/**
 * The Xcode whose iOS a lease is on (AFK-15312): this Mac's default one (`xcodeFor`) where
 * it is of that major, else the newest that is, else the default.
 */
export function xcodeOfRuntime(xcodes: Xcode[], version: string | null): Xcode | null {
  const own = xcodeFor(xcodes, undefined);
  const of = xcodes.filter((x) => version && majorOf(x.version) === majorOf(version)).sort((a, b) => newestFirst(a.version, b.version));
  return of.find((x) => x === own) ?? of[0] ?? own;
}

/** The ref a build's checkout is at: a commit as given, a branch under the cache's afk remote. */
export function refToResolve(ref: string): string {
  const r = ref.trim();
  if (/^[0-9a-f]{7,40}$/i.test(r)) return `${r}^{commit}`;
  return `refs/remotes/afk/${r.replace(/^refs\/heads\//, "")}`;
}

/** The websocket address a stream goes to: the side port directly on this Mac, through Serve's /ws mount elsewhere. */
export function streamUrl(coordinator: string, local: boolean, port: number | null, streamPath: string): string {
  if (local && port) return `ws://127.0.0.1:${port}${streamPath}`;
  const u = new URL(coordinator);
  return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/ws${streamPath}`;
}

/**
 * The printers CUPS offers, from `lpstat -l -e`: each line a destination, its
 * kind and its URI. A network printer CUPS found by Bonjour is offered as a
 * temporary driverless queue, which `lp -d` creates on first use and CUPS
 * renders for (text, PDF, images), so nothing is added to the Mac's printers.
 * Its name is its Bonjour name, decoded from the URI.
 */
export function parseLpstatE(text: string): MacNetworkDevice[] {
  const out: MacNetworkDevice[] = [];
  for (const line of text.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\S+\s+(\S+)/.exec(line.trim());
    if (!m) continue;
    const [, destination, , uri] = m;
    const dnssd = /^ipps?:\/\/(.+?)\._ipps?\._tcp\./.exec(uri);
    let name = destination.replace(/_+$/, "").replace(/_/g, " ");
    if (dnssd) {
      try {
        name = decodeURIComponent(dnssd[1]);
      } catch {
        // Keep the destination's.
      }
    }
    out.push({ kind: "printer", name, destination });
  }
  return out;
}

/** The instances a `dns-sd -B` browse saw added. */
export function parseBrowse(text: string, type: string): string[] {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf(`${type}.`);
    if (at < 0 || !/\sAdd\s/.test(line.slice(0, at))) continue;
    const name = line.slice(at + type.length + 1).trim();
    if (name) names.add(name);
  }
  return [...names];
}

/** Where a `dns-sd -L` resolve says an instance is, and its TXT record's model (`ty=`). */
export function parseResolve(text: string): { host: string; port: number; model?: string } | null {
  const at = /can be reached at (\S+?)\.?:(\d+)/.exec(text);
  if (!at) return null;
  const ty = /(?:^|\s)ty=((?:\\ |[^\s])+)/.exec(text);
  return { host: at[1], port: Number(at[2]), ...(ty ? { model: ty[1].replace(/\\ /g, " ") } : {}) };
}

/**
 * The receipt printers that answer their maker's own broadcast rather than
 * Bonjour (AFK-9544): Epson's on UDP 3289, to a 14-byte query, with the
 * model from byte 19 of an `EPSONq` reply and no MAC in it, as a TM-T20III's
 * real reply shows (AFK-9766), so its MAC comes from this Mac's ARP table;
 * Star's on UDP 22222, to `STR_BCAST`, with the model from 36 and the MAC at
 * 78–84.
 */
export const VENDOR_DISCOVERY = {
  epson: {
    port: 3289,
    query: Buffer.concat([Buffer.from("EPSONQ"), Buffer.from([0x03, 0, 0, 0, 0, 0, 0, 0])]),
    reply: "EPSONq",
    mac: null,
    model: 19,
    fallback: "Epson printer",
  },
  star: {
    port: 22222,
    query: Buffer.concat([Buffer.from("STR_BCAST"), Buffer.alloc(7), Buffer.from("RQ1.0.0"), Buffer.from([0, 0, 0x1c, 0x64, 0x31])]),
    reply: null,
    mac: 78,
    model: 36,
    fallback: "Star printer",
  },
} as const;
export type PrinterVendor = keyof typeof VENDOR_DISCOVERY;

/** The MAC `arp -n <address>` shows, as six bytes; macOS drops leading zeros ("0:5:63:…"). Null where it has none. */
export function parseArp(text: string): Buffer | null {
  const m = /\bat ([0-9a-f]{1,2}(?::[0-9a-f]{1,2}){5})\b/i.exec(text);
  return m ? Buffer.from(m[1].split(":").map((b) => parseInt(b, 16))) : null;
}

/**
 * A printer from its maker's discovery reply, sent from `from`: named by its
 * model and the last three bytes of its MAC, as an HP names itself on
 * Bonjour ("TM-T20III [1F7F63]"), so the name, and the client a person set
 * against it, outlast a new address. The MAC is the reply's own where the
 * maker puts one there, and otherwise `arpMac`, what this Mac's ARP table
 * holds for `from`; where neither has one, the address stands in. A reply
 * that isn't the maker's, or is too short to hold what it should, is no
 * printer.
 */
export function parseVendorReply(vendor: PrinterVendor, reply: Buffer, from: string, arpMac: Buffer | null = null): MacNetworkDevice | null {
  const v = VENDOR_DISCOVERY[vendor];
  if (!vendorReply(v, reply)) return null;
  const mac = v.mac === null ? arpMac : reply.subarray(v.mac, v.mac + 6);
  const real = realMac(mac);
  if (v.mac !== null && !real) return null;
  const model = replyModel(reply, v.model);
  const tail = real ? mac.subarray(3).toString("hex").toUpperCase() : from;
  return { kind: "printer", name: `${model || v.fallback} [${tail}]`, ...(model ? { model } : {}), host: from, port: 9100 };
}

/** Whether a reply is its maker's, where the maker marks its replies, and long enough to hold the MAC and the model's first byte. */
function vendorReply(v: (typeof VENDOR_DISCOVERY)[PrinterVendor], reply: Buffer): boolean {
  if (v.reply && !reply.subarray(0, v.reply.length).equals(Buffer.from(v.reply))) return false;
  return reply.length >= (v.mac === null ? v.model + 1 : v.mac + 6);
}

/** Six bytes that are a MAC: neither all zeros nor all ones. */
function realMac(mac: Buffer | null): mac is Buffer {
  return mac !== null && mac.length === 6 && !mac.every((b) => b === 0) && !mac.every((b) => b === 0xff);
}

/** The printable text a reply holds from `at` to its NUL, at most 64 bytes. */
function replyModel(reply: Buffer, at: number): string {
  const end = reply.indexOf(0, at);
  return reply
    .subarray(at, Math.min(end < 0 ? reply.length : end, at + 64))
    .toString("latin1")
    .replace(/[^\x20-\x7e]/g, "")
    .trim();
}

/** Where a broadcast reaches each IPv4 network this Mac is on, beside the limited broadcast; a /31 or /32 has none. */
export function broadcastAddresses(interfaces: ReturnType<typeof networkInterfaces>): string[] {
  const out = new Set<string>(["255.255.255.255"]);
  for (const list of Object.values(interfaces)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const ip = a.address.split(".").map(Number);
      const mask = a.netmask.split(".").map(Number);
      if (ip.length !== 4 || mask.length !== 4 || mask.reduce((n, m) => n + (m.toString(2).match(/1/g)?.length ?? 0), 0) > 30) continue;
      out.add(ip.map((b, i) => (b | (~mask[i] & 0xff)) & 0xff).join("."));
    }
  }
  return [...out];
}

/** `AFK_MAC_PRINTERS`, for printers that do not advertise: "Receipt=192.168.1.50:9100,Kitchen=10.0.0.7". Port 9100 unless named. */
export function parsePrinterOverrides(value: string | undefined): MacNetworkDevice[] {
  const out: MacNetworkDevice[] = [];
  for (const part of (value ?? "").split(",")) {
    const m = /^\s*([^=]+?)\s*=\s*([^:\s]+)(?::(\d+))?\s*$/.exec(part);
    if (!m) continue;
    out.push({ kind: "printer", name: m[1], host: m[2], port: m[3] ? Number(m[3]) : 9100 });
  }
  return out;
}

/** One printer per name: CUPS's way and a raw socket, where both find it, become one. */
export function mergePrinters(...lists: MacNetworkDevice[][]): MacNetworkDevice[] {
  const byName = new Map<string, MacNetworkDevice>();
  for (const d of lists.flat()) {
    const key = d.name.trim().toLowerCase();
    const seen = byName.get(key);
    // The first source to name a field keeps it; the others fill what it left out.
    byName.set(key, seen ? ({ ...dropUndefined(d), ...dropUndefined(seen) } as MacNetworkDevice) : { ...d });
  }
  return [...byName.values()];
}

function dropUndefined(d: MacNetworkDevice): Partial<MacNetworkDevice> {
  return Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined));
}

/** The iPhones and iPads paired with this Mac, from `devicectl list devices --json-output`: the tills it can reach. */
export function parseDevicectl(json: string): MacNetworkDevice[] {
  const parsed = JSON.parse(json) as { result?: { devices?: { identifier?: string; deviceProperties?: unknown; hardwareProperties?: unknown; connectionProperties?: unknown }[] } };
  const out: MacNetworkDevice[] = [];
  for (const d of parsed.result?.devices ?? []) {
    const props = (d.deviceProperties ?? {}) as { name?: string };
    const hw = (d.hardwareProperties ?? {}) as { deviceType?: string; marketingName?: string; productType?: string };
    const conn = (d.connectionProperties ?? {}) as { pairingState?: string; tunnelState?: string; transportType?: string };
    if (!/iPhone|iPad/.test(hw.deviceType ?? "") || conn.pairingState !== "paired" || !props.name) continue;
    const state = conn.tunnelState === "connected" ? `connected${conn.transportType ? ` (${conn.transportType})` : ""}` : "paired";
    out.push({ kind: "till", name: props.name, model: hw.marketingName ?? hw.productType, id: d.identifier, state });
  }
  return out;
}

/** CUPS's request id from `lp`'s answer: "request id is HP_ENVY-12 (1 file(s))". */
export function lpRequestId(text: string): string | null {
  return /request id is (\S+)/.exec(text)?.[1] ?? null;
}

/** The last `max` characters of a log, cut at a line: by default what a job's row keeps of it (`JOB_LOG_TAIL` in coordinator.ts), the whole staying in `logs/<job>.log` to be sent as its `log` (AFK-8995). */
export function tail(text: string, max = 64_000): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const nl = cut.indexOf("\n");
  return nl >= 0 ? cut.slice(nl + 1) : cut;
}

/** xcodebuild's actions, which a build's `extraArgs` may carry (`build-for-testing`) and `-showBuildSettings` must not be given. */
const XCODEBUILD_ACTIONS = new Set(["build", "build-for-testing", "test", "test-without-building", "analyze", "archive", "clean", "install", "installsrc", "docbuild"]);

export function withoutActions(args: string[]): string[] {
  return args.filter((a) => !XCODEBUILD_ACTIONS.has(a));
}

/** One target's entry in `xcodebuild -showBuildSettings -json`. */
export interface TargetSettings {
  target: string;
  buildSettings: Record<string, string>;
}

/**
 * The app a scheme's build made (AFK-695): where its target's settings say
 * it is, never the first app in a folder other schemes' builds share. A UI
 * test bundle's app is its runner. The scheme's own target first; otherwise
 * the one app it builds; null where it builds none (a framework), and why
 * where it builds several and none is the scheme's.
 */
export function schemeApp(settings: TargetSettings[], scheme: string): { dir: string; name: string } | { error: string } | null {
  const apps = settings.flatMap(({ target, buildSettings: s }) => {
    const dir = s.TARGET_BUILD_DIR ?? s.BUILT_PRODUCTS_DIR;
    if (!dir) return [];
    if (s.PRODUCT_TYPE === "com.apple.product-type.application" || s.WRAPPER_EXTENSION === "app") {
      return [{ target, dir, name: s.FULL_PRODUCT_NAME ?? `${s.PRODUCT_NAME ?? target}.app`, runner: false }];
    }
    // A UI test bundle's TARGET_BUILD_DIR is its runner's own PlugIns; the
    // runner sits in BUILT_PRODUCTS_DIR (AFK-895).
    if (s.PRODUCT_TYPE === "com.apple.product-type.bundle.ui-testing") {
      return [{ target, dir: s.BUILT_PRODUCTS_DIR ?? dir, name: `${s.PRODUCT_NAME ?? target}-Runner.app`, runner: true }];
    }
    return [];
  });
  if (apps.length === 0) return null;
  const real = apps.filter((a) => !a.runner);
  const own = apps.find((a) => a.target === scheme) ?? (apps.length === 1 ? apps[0] : real.length === 1 ? real[0] : null);
  if (!own) return { error: `scheme ${scheme} builds ${apps.length} apps (${apps.map((a) => a.name).join(", ")}) and none is its own target's` };
  return { dir: own.dir, name: own.name };
}

/** A test's environment as xcodebuild hands it to the test runner: each name under TEST_RUNNER_ (AFK-695). */
export function testRunnerEnv(env: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k.startsWith("TEST_RUNNER_") ? k : `TEST_RUNNER_${k}`, String(v)]));
}

/** A lander check's services as this Mac reaches them (AFK-910): each port afk's side has, and the one it listens on here. */
export interface LocalForward {
  service: string;
  port: number;
  localPort: number;
}

/** A service's name as an environment variable's stem, as afk's checks name them. */
export function envStem(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/**
 * What a job's steps and test runner are told of its forwarded services:
 * `<NAME>_HOST` (this Mac's loopback, or for a job in a VM the host's side
 * of its bridge, AFK-1682), `<NAME>_PORT` (its first port's, here) and
 * `<NAME>_PORT_<port>` for each, as an image check's container is told.
 */
export function forwardEnv(forwards: LocalForward[], host = "127.0.0.1"): Record<string, string> {
  const env: Record<string, string> = {};
  for (const f of forwards) {
    const n = envStem(f.service);
    env[`${n}_HOST`] = host;
    env[`${n}_PORT`] ??= String(f.localPort);
    env[`${n}_PORT_${f.port}`] = String(f.localPort);
  }
  return env;
}

/**
 * The forwards a build or test opens: a lander check's services (AFK-910),
 * and the session's own ports it named in `reach` (AFK-896), which afk keys
 * by the job itself under the service `session`.
 */
export function forwardsOf(jobId: string, spec: Pick<BuildSpec, "forward" | "reach" | "reachPort">): NonNullable<BuildSpec["forward"]>[] {
  return [
    ...(spec.forward ? [spec.forward] : []),
    ...(spec.reach?.length ? [{ id: jobId, services: [{ name: "session", ports: spec.reach }], port: spec.reachPort ?? null }] : []),
  ];
}

/** The variable naming the file a job finds its landing's changed paths in (AFK-3257), as a cell's check pod is told it. */
export const CHANGED_PATHS_ENV = "AFK_CHANGED_PATHS";

/**
 * A job's changed paths as its file holds them (AFK-3257): one path a line,
 * each line ending in a newline, empty for none; null where the hub sent no
 * list, or one no line can hold, so the job is told of no file.
 */
export function changedPathsText(paths: unknown): string | null {
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && !/[\n\r]/.test(p))) return null;
  return (paths as string[]).map((p) => `${p}\n`).join("");
}

/** A test's env with `${NAME}` filled from `vars` (a forward's ports); a name it doesn't have is left as written. */
export function expandEnv(env: Record<string, string> | undefined, vars: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env ?? {}).map(([k, v]) => [k, String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string) => vars[name] ?? m)]),
  );
}

/** A job id as afk mints them, so one never names a path of its own. */
/** Whether a name is a job id, as `safeJobId` takes one. */
const isJobId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-z-]{8,64}$/i.test(id);

/**
 * Run `fn` with git's environment for afk's remote: the agent's token in a
 * mode-600 git config file, in a fresh mode-700 directory removed once `fn`
 * is done, and the environment naming only that file (`include.path`), never
 * the token (AFK-859). On a command line or in the environment, `ps -E` would
 * print it to anything else on this Mac, a job's own code among them; and it
 * never expires. Nothing names a place under the agent's work directory for
 * it to stay, so it lives only for the fetch.
 */
export async function withFetchCredential<T>(
  coordinator: string,
  token: string,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
  door: DoorFiles | null = null,
): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-mac-fetch-"));
  try {
    chmodSync(dir, 0o700);
    const file = path.join(dir, "gitconfig");
    // On a hub the door asks for the Mac's certificate too (AFK-1931), named by path: git reads it there.
    const cert = door ? `\tsslCert = ${door.pem}\n\tsslKey = ${door.pem}\n` : "";
    writeFileSync(file, `[http "${coordinator.replace(/\/+$/, "")}/git/"]\n\textraHeader = Authorization: Bearer ${token}\n${cert}`, { mode: 0o600 });
    chmodSync(file, 0o600);
    const count = Number(process.env.GIT_CONFIG_COUNT);
    const n = Number.isInteger(count) && count > 0 ? count : 0;
    return await fn({
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(n + 1),
      [`GIT_CONFIG_KEY_${n}`]: "include.path",
      [`GIT_CONFIG_VALUE_${n}`]: file,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** openssl's arguments for a signing job's .p12: the password read from `pass`, never named itself. */
export function p12ExportArgs(files: { key: string; cert: string; p12: string; pass: string }): string[] {
  return ["pkcs12", "-export", "-inkey", files.key, "-in", files.cert, "-out", files.p12, "-passout", `file:${files.pass}`];
}

/** Whether `issuer`, as PEM, is a CA that signed `cert`: its name alone is not enough. */
function signedBy(cert: X509Certificate, issuer: string): boolean {
  try {
    const ca = new X509Certificate(issuer);
    return ca.ca && cert.checkIssued(ca) && cert.verify(ca.publicKey);
  } catch {
    // One node can't read is not the issuer codesign needs either.
    return false;
  }
}

const SYSTEM_KEYCHAIN = "/Library/Keychains/System.keychain";

/**
 * What a signing job's log says of its identity's issuer, Apple's WWDR
 * intermediate for a real one (AFK-11379), against `held`, the System
 * keychain's certificates as PEM. For a user that never logs in, codesign
 * builds the chain to Apple's root from that keychain alone, whatever the
 * job's own holds, and fails without it: errSecInternalComponent. Only root
 * writes there, so setup-mac-host.sh puts Apple's in. Null for a self-signed
 * identity, which needs none.
 */
export function issuerLine(certificate: string, held: string): string | null {
  const cert = new X509Certificate(pemCertificate(certificate));
  if (cert.checkIssued(cert)) return null;
  const name = cert.issuer.split("\n").join(", ");
  const certs = held.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
  if (certs.some((c) => signedBy(cert, c))) return `▸ the identity's issuer is in this Mac's System keychain (${name})\n`;
  return `▸ this Mac's System keychain lacks the identity's issuer (${name}), so codesign may find no chain to Apple's root: on a dedicated host, run scripts/setup-mac-host.sh again\n`;
}

/** Say whether this Mac holds the identity's issuer; the signing goes on either way, since a logged-in user's login keychain may hold it. */
async function sayIssuer(certificate: string, say: (s: string) => void): Promise<void> {
  const held = await run("/usr/bin/security", ["find-certificate", "-a", "-p", SYSTEM_KEYCHAIN]).catch(() => "");
  const line = issuerLine(certificate, held);
  if (line) say(line);
}

/**
 * A job's identity as a .p12 at `p12`, made in `dir` from the key and
 * certificate written there and deleted again. The password reaches openssl
 * in a file beside the key, never its environment or argv, where ps -E would
 * print it (AFK-859); it is handed back for the import. The job's log is told
 * first whether this Mac holds the identity's issuer.
 */
export async function makeP12(dir: string, m: SigningMaterial, p12: string, say: (s: string) => void): Promise<string> {
  await sayIssuer(m.certificate, say);
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  writeFileSync(key, m.key.endsWith("\n") ? m.key : `${m.key}\n`, { mode: 0o600 });
  writeFileSync(cert, pemCertificate(m.certificate), { mode: 0o600 });
  const password = randomBytes(24).toString("hex");
  const pass = path.join(dir, "p12-pass");
  writeFileSync(pass, password, { mode: 0o600 });
  try {
    await run("/usr/bin/openssl", p12ExportArgs({ key, cert, p12, pass }));
  } finally {
    rmSync(pass, { force: true });
    rmSync(key, { force: true });
  }
  return password;
}

export function safeJobId(id: unknown): string {
  const s = String(id ?? "");
  if (!/^[0-9a-z-]{8,64}$/i.test(s)) throw new Error(`${s.slice(0, 40)} is not a job`);
  return s;
}

/** What a session may do to its own simulator lease (AFK-996), each a `simctl --set` on that lease's device alone. */
export const SIM_OPS = ["boot", "openurl", "screenshot", "pbcopy", "pbpaste", "add-root-cert", "privacy"] as const satisfies typeof HUB_SIM_OPS;
export type SimOp = (typeof SIM_OPS)[number];

/** `simctl privacy`'s actions; its services are simctl's to judge, by name. */
const PRIVACY_ACTIONS = new Set(["grant", "revoke", "reset"]);

/**
 * The simctl calls one lease operation makes, from what afk sent and what
 * this agent holds (AFK-996). The set and udid are the lease's own, never
 * afk's to name, so a root certificate or a privacy grant reaches that
 * device alone, never the Mac's own keychain or another lease's device.
 * `file` is where a call's file goes (a certificate, a screenshot), which
 * the caller makes; `input` goes to its stdin.
 */
export function simOpCalls(lease: { set: string; udid: string }, op: string, args: Record<string, unknown>, file = ""): { argv: string[]; input?: string; timeout?: number }[] {
  const on = ["--set", lease.set];
  const str = (v: unknown, name: string, max: number, pattern?: RegExp) => {
    if (typeof v !== "string" || !v || v.length > max || (pattern && !pattern.test(v))) throw new Error(`${op} needs ${name}`);
    return v;
  };
  if (!lease.set || !lease.udid) throw new Error("the lease has no device up yet");
  switch (op) {
    case "boot":
      // Booting a booted device fails, which is the state asked for; bootstatus waits until it is up.
      return [{ argv: [...on, "boot", lease.udid] }, { argv: [...on, "bootstatus", lease.udid, "-b"], timeout: 300_000 }];
    case "openurl":
      return [{ argv: [...on, "openurl", lease.udid, str(args.url, "a url with a scheme, at most 4096 characters", 4096, /^[a-z][a-z0-9+.-]*:\S+$/i)] }];
    case "screenshot":
      return [{ argv: [...on, "io", lease.udid, "screenshot", "--type=png", file] }];
    case "pbcopy":
      if (typeof args.text !== "string" || args.text.length > 1_000_000) throw new Error("pbcopy needs text, at most 1 MB");
      return [{ argv: [...on, "pbcopy", lease.udid], input: args.text }];
    case "pbpaste":
      return [{ argv: [...on, "pbpaste", lease.udid] }];
    case "add-root-cert":
      return [{ argv: [...on, "keychain", lease.udid, "add-root-cert", file] }];
    case "privacy": {
      const action = str(args.action, "an action: grant, revoke or reset", 10);
      if (!PRIVACY_ACTIONS.has(action)) throw new Error("privacy's action is grant, revoke or reset");
      const service = str(args.service, "a service, as simctl privacy names it (photos, location, camera, all…)", 40, /^[a-z][a-z-]*$/);
      const bundle = args.bundleId === undefined && action === "reset" ? null : str(args.bundleId, "the app's bundle id", 200, /^[A-Za-z0-9.-]+$/);
      return [{ argv: [...on, "privacy", lease.udid, action, service, ...(bundle ? [bundle] : [])] }];
    }
    default:
      throw new Error(`a simulator does not ${op}: ${SIM_OPS.join(", ")}`);
  }
}

/** The web inspector's socket among a launchd_sim's open Unix sockets (`lsof -Fn`): what Safari's Develop menu reaches. */
export function inspectorSocketIn(lsof: string): string | null {
  const line = lsof.split("\n").find((l) => l.startsWith("n") && l.endsWith("/com.apple.webinspectord_sim.socket"));
  return line ? line.slice(1) : null;
}

/** The pid of the launchd_sim serving a device, from a `ps -axo pid=,args=` listing: its command line names the device's directory. */
export function launchdSimOf(ps: string, udid: string): number | null {
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\S*launchd_sim)\s(.*)$/.exec(line);
    if (m && m[3].includes(`/${udid}/data/`)) return Number(m[1]);
  }
  return null;
}

/** Appium and its XCUITest driver as afk pins them (AFK-695): a client product's own, so its tests prove the lease and not a new Appium. */
export const APPIUM_VERSION = "2.13.1";
export const APPIUM_XCUITEST_VERSION = "9.10.5";
/** The WebDriverAgent that driver carries, prebuilt for the simulator by Appium, so no xcodebuild runs against a lease's private set. */
export const WDA_VERSION = "9.15.3";
export const WDA_SHA256 = "39779667b0845bc4076bf4139ce9e343b723971bf7ce5168b08d3f836b664ea9";

/**
 * What a lease's Appium starts every session with: bound to that lease's
 * device in its set, WebDriverAgent preinstalled rather than built, on ports
 * of its own, and never Simulator.app's window (`isHeadless`), which would
 * open over whatever the Mac's user is doing.
 */
export function appiumCaps(udid: string, set: string, wda: string, ports: { wda: number; mjpeg: number }): Record<string, unknown> {
  return {
    platformName: "iOS",
    "appium:automationName": "XCUITest",
    "appium:udid": udid,
    "appium:simulatorDevicesSetPath": set,
    "appium:usePreinstalledWDA": true,
    "appium:prebuiltWDAPath": wda,
    "appium:wdaLocalPort": ports.wda,
    "appium:mjpegServerPort": ports.mjpeg,
    "appium:isHeadless": true,
  };
}

/** The Appium servers an agent killed outright left running: the pids of node running this agent's pinned Appium. */
export function strayAppiums(ps: string, script: string): number[] {
  const pids: number[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+\S+\s+(\S+)/.exec(line);
    if (m && m[2] === script) pids.push(Number(m[1]));
  }
  return pids;
}

// ---------------------------------------------------------------------------
// The agent.

// ── Signing (AFK-645) ─────────────────────────────────────────────────────

/**
 * What afk hands a signing job, once (AFK-645): an identity and its
 * profiles, from OpenBao, for this job alone. No Mac keeps an identity: the
 * agent imports it into a keychain of the job's own, signs, and deletes it.
 */
export interface SigningMaterial {
  /** The identity's private key, PEM. */
  key: string;
  /** Its certificate from Apple: base64 DER, or PEM. */
  certificate: string;
  /** Its provisioning profiles, each a .mobileprovision as base64. */
  profiles: string[];
  /** A delivery's App Store Connect key, for validating or uploading. */
  ascKey?: { keyId: string; issuerId: string; p8: string };
  /** Files a delivery's steps read, by variable: base64 content, written for the job and deleted with it. */
  files?: Record<string, string>;
}

/** afk's answer to a signing fetch, checked to the shape the agent uses; anything else is refused. */
export function readSigningMaterial(v: unknown): SigningMaterial {
  const r = (v ?? {}) as Record<string, unknown>;
  const str = (x: unknown, what: string) => {
    if (typeof x !== "string" || !x.trim()) throw new Error(`the signing material has no ${what}`);
    return x;
  };
  const key = str(r.key, "private key");
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) throw new Error("the signing material's key is not a PEM private key");
  const profiles = Array.isArray(r.profiles) ? r.profiles.map((p) => str(p, "profile")) : [];
  const out: SigningMaterial = { key, certificate: str(r.certificate, "certificate"), profiles };
  if (r.ascKey && typeof r.ascKey === "object") {
    const a = r.ascKey as Record<string, unknown>;
    out.ascKey = { keyId: str(a.keyId, "App Store Connect key id"), issuerId: str(a.issuerId, "App Store Connect issuer id"), p8: str(a.p8, "App Store Connect key") };
    if (!/^[A-Z0-9]{6,20}$/.test(out.ascKey.keyId)) throw new Error("the App Store Connect key id is not one");
  }
  if (r.files && typeof r.files === "object") {
    const files: Record<string, string> = {};
    for (const [k, val] of Object.entries(r.files as Record<string, unknown>)) {
      if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k)) throw new Error(`${k.slice(0, 40)} is not a variable's name`);
      files[k] = str(val, k);
    }
    out.files = files;
  }
  return out;
}

/** A certificate as PEM, from base64 DER or PEM as Apple's API and a paste give it. */
export function pemCertificate(cert: string): string {
  const t = cert.trim();
  if (t.startsWith("-----BEGIN CERTIFICATE-----")) return `${t}\n`;
  const b64 = t.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new Error("the certificate is neither PEM nor base64");
  return `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
}

/** The identities `security find-identity -p codesigning <keychain>` lists: its SHA-1 and its name. */
export function parseIdentities(text: string): { hash: string; name: string }[] {
  const out: { hash: string; name: string }[] = [];
  for (const m of text.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/gm)) {
    if (!out.some((o) => o.hash === m[1])) out.push({ hash: m[1], name: m[2] });
  }
  return out;
}

/** The keychains `security list-keychains -d user` names, in order. */
export function parseKeychainList(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * An export's options for App Store Connect, signed by hand with the
 * job's identity and profiles: what `xcodebuild -exportArchive` reads. The
 * upload is altool's, after, so the export only writes the .ipa.
 */
export function exportOptionsPlist(o: { teamId: string; identity: string; profiles: Record<string, string> }): string {
  const profiles = Object.entries(o.profiles)
    .map(([bundle, name]) => `\t\t<key>${xml(bundle)}</key>\n\t\t<string>${xml(name)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyLists-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>method</key>
\t<string>app-store-connect</string>
\t<key>destination</key>
\t<string>export</string>
\t<key>signingStyle</key>
\t<string>manual</string>
\t<key>signingCertificate</key>
\t<string>${xml(o.identity)}</string>
\t<key>teamID</key>
\t<string>${xml(o.teamId)}</string>
\t<key>provisioningProfiles</key>
\t<dict>
${profiles}
\t</dict>
\t<key>manageAppVersionAndBuildNumber</key>
\t<false/>
\t<key>uploadSymbols</key>
\t<true/>
</dict>
</plist>
`;
}

/** A profile's bundle id from its application-identifier entitlement, `TEAMID.com.example.app`; a wildcard is kept as it is. */
export function profileBundleId(appIdentifier: string, teamId: string | null): string | null {
  if (!appIdentifier) return null;
  return teamId && appIdentifier.startsWith(`${teamId}.`) ? appIdentifier.slice(teamId.length + 1) : appIdentifier.replace(/^[A-Z0-9]{10}\./, "");
}

/** How altool's `--output-format json` answer went: its success message, or its errors in a line each. */
export function altoolOutcome(json: string): { ok: boolean; said: string } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json.slice(json.indexOf("{"))) as Record<string, unknown>;
  } catch {
    return { ok: false, said: json.trim().slice(-2000) || "altool said nothing" };
  }
  const errors = (parsed["product-errors"] as { message?: string; userInfo?: { NSLocalizedFailureReason?: string } }[] | undefined) ?? [];
  if (errors.length > 0) return { ok: false, said: errors.map((e) => [e.message, e.userInfo?.NSLocalizedFailureReason].filter(Boolean).join(": ")).join("\n").slice(0, 4000) };
  const message = String(parsed["success-message"] ?? "");
  return { ok: Boolean(message), said: message || JSON.stringify(parsed).slice(0, 2000) };
}

/** pymobiledevice3, which takes a physical till's screenshot with no root (AFK-645): pinned, as Appium and idb-companion are. */
export const PYMOBILEDEVICE3_VERSION = "11.29.0";

/** A till as `devicectl list devices` names it: by its CoreDevice identifier, with its hardware udid, which pymobiledevice3 takes. */
export function tillOf(json: string, identifier: string): { identifier: string; udid: string; name: string } | null {
  const parsed = JSON.parse(json) as { result?: { devices?: { identifier?: string; deviceProperties?: { name?: string }; hardwareProperties?: { udid?: string }; connectionProperties?: { pairingState?: string } }[] } };
  const d = (parsed.result?.devices ?? []).find((x) => x.identifier === identifier && x.connectionProperties?.pairingState === "paired");
  if (!d?.hardwareProperties?.udid || !d.identifier) return null;
  return { identifier: d.identifier, udid: d.hardwareProperties.udid, name: d.deviceProperties?.name ?? d.identifier };
}

/** A process on a till whose executable is in the app's bundle, from `devicectl device info processes`: its pid. */
export function appPids(json: string, appUrl: string): number[] {
  const parsed = JSON.parse(json) as { result?: { runningProcesses?: { executable?: string; processIdentifier?: number }[] } };
  const prefix = appUrl.replace(/\/?$/, "/");
  return (parsed.result?.runningProcesses ?? []).filter((p) => p.executable?.startsWith(prefix) && typeof p.processIdentifier === "number").map((p) => p.processIdentifier!);
}

const AFK_HOME = process.env.AFK_HOME ?? path.join(homedir(), ".afk");
const WORK = path.join(AFK_HOME, "mac");
const POLL_GAP_MS = 1_000;
const REHELLO_MS = 10 * 60_000;
const BUILDS_KEPT_MS = 2 * 24 * 3_600_000;
const SETS_KEPT_MS = 7 * 24 * 3_600_000;
/** A recording nobody stops ends here, as afk ends one (`RECORDING_MAX_MS` in recordings.ts). */
const RECORDING_MAX_MS = 60 * 60_000;
/** How long a finished recording afk lost is kept for it to fetch again (AFK-928): an install's restart, and then some. */
export const TAKE_KEPT_MS = 30 * 60_000;
/** How long a new recording of a lease waits for the one it replaces to end (AFK-956): simctl writing out its file. */
const REPLACE_WAIT_MS = 15_000;
/**
 * The most one build slot's repos may hold together, DerivedData and
 * checkouts both (AFK-872): past it, the repo built longest ago goes first.
 * `AFK_MAC_SLOT_GB` in the LaunchAgent overrides it.
 */
export const SLOT_MAX_BYTES = (Number(process.env.AFK_MAC_SLOT_GB) || 8) * 2 ** 30;
/** A repo built in a slot this recently is never removed: a job may be on it. */
export const SLOT_IN_USE_MS = 60 * 60_000;

function log(...args: unknown[]): void {
  console.log(new Date().toISOString(), ...args);
}

function run(file: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: opts.timeout ?? 300_000, encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES, env: opts.env ?? process.env, cwd: opts.cwd },
      (err, stdout, stderr) => (err ? reject(new Error(`${overrunOf(err)}${(stderr || err.message).trim()}`)) : resolve(stdout)),
    );
  });
}

const simctl = (args: string[], timeout?: number) => run("xcrun", ["simctl", ...args], { timeout });

/** The last listing of the Mac's processes, shared by every job read while it runs or within half a second of its answer (AFK-9846). */
let procsHeld: { at: number | null; rows: Promise<ProcRow[]> } | null = null;

/**
 * Every process on this Mac with its memory footprint (`parseTop`): one
 * sample of `top`, which took about a second in a VM of 8 GiB, so jobs
 * read at once share it.
 */
function procRows(now = Date.now()): Promise<ProcRow[]> {
  const held = procsHeld;
  if (held && (held.at === null || now - held.at <= MEMORY_EVERY_MS / 2)) return held.rows;
  const next: { at: number | null; rows: Promise<ProcRow[]> } = { at: null, rows: run("/usr/bin/top", ["-l", "1", "-stats", "pid,ppid,uid,mem"], { timeout: 10_000 }).then(parseTop) };
  next.rows.then(
    () => (next.at = Date.now()),
    () => (next.at = 0),
  );
  procsHeld = next;
  return next.rows;
}

/**
 * Why a command failed, for whoever asked (AFK-2688): what it said on
 * stderr, or, where it said nothing, how it ended. simctl crashes silently
 * when it can't reach a pasteboard, and node's own message names only the
 * command line, so a refusal said "Command failed" and nothing more.
 */
export function failureOf(what: string, err: { code?: unknown; signal?: unknown; killed?: boolean; message: string }, stderr: string, timeout?: number): string {
  const said = stderr.trim();
  if (said) return `${what}: ${said.slice(-2000)}`;
  if (err.killed && timeout) return `${what} timed out after ${Math.round(timeout / 1000)} s, saying nothing on stderr`;
  if (typeof err.signal === "string" && err.signal) return `${what} was killed by ${err.signal}, saying nothing on stderr`;
  if (typeof err.code === "number") {
    const sig = err.code > 128 ? Object.entries(osConstants.signals).find(([, n]) => n === (err.code as number) - 128)?.[0] : undefined;
    return `${what} exited ${err.code}${sig ? ` (${sig})` : ""}, saying nothing on stderr`;
  }
  return `${what}: ${err.message.trim()}`;
}

/**
 * What a lease user's pbcopy or pbpaste asks the root helper (AFK-2688), or
 * null where the op isn't one or there is no lease user. simctl stages the
 * text on a host pasteboard, which only a GUI session has, so the helper
 * runs it as the lease user inside `afk-console`'s; through sudo alone it
 * crashes and says nothing.
 */
export function pasteboardRequest(user: string | null | undefined, op: string, udid: string, args: Record<string, unknown>): HelperRequest | null {
  if (!user || (op !== "pbcopy" && op !== "pbpaste")) return null;
  return op === "pbcopy" ? { verb: "pasteboard", name: user, op: "copy", udid, text: String(args.text) } : { verb: "pasteboard", name: user, op: "paste", udid };
}

/** Run simctl with `input` on its stdin, answering its stdout alone (a clipboard's text), or why it failed as the error. */
function simctlWith(args: string[], input: string | undefined, timeout: number, user?: string | null): Promise<string> {
  const c = user ? asUser(user, "/usr/bin/xcrun", ["simctl", ...args]) : { file: "xcrun", args: ["simctl", ...args] };
  const what = `simctl ${args[0] === "--set" ? args[2] : args[0]}`;
  return new Promise((resolve, reject) => {
    const child = execFile(c.file, c.args, { timeout, encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES }, (err, stdout, stderr) =>
      err ? reject(new Error(`${overrunOf(err)}${failureOf(what, err, stderr, timeout)}`)) : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

// ── Lease users (AFK-1005) ──────────────────────────────────────────────────
//
// On a Mac `scripts/setup-mac-host.sh` set up, this agent runs as a
// dedicated non-admin user, and a simulator lease runs as a one-shot lease
// user instead: one per session, made by the root helper (`helper.mts`) and
// deleted once its session can never come back, which takes its devices and
// everything they touched with it. The app under test runs there, never in a
// person's account or this agent's. Its egress is its own pf anchor: Apple's
// addresses and whatever `AFK_MAC_LEASE_ALLOW` adds, the raw printers its
// session leases, and the agent's listeners for the session's own ports.
// Every command on its devices runs as it through sudo, which the agent's
// sudoers line allows for xcrun, the companion and `lease-run` alone: the
// last runs a lease's Appium, reaches its web inspector (AFK-1762) and runs
// what is stopped as SIGINT stops it, which sudo would not relay (AFK-2687).

/** The root helper's socket: where there is one, simulator leases run as lease users. */
export const HELPER_SOCKET = process.env.AFK_MAC_HELPER_SOCKET ?? "/var/run/afk-mac-helper.sock";
/** What a lease user runs that is afk's: the pinned idb-companion, Appium and `lease-run`, which the host's setup puts where every user can read them. */
const LEASE_TOOLS = process.env.AFK_MAC_LEASE_TOOLS ?? "/opt/afk";
/** Fresh users kept made and warmed ahead of the sessions that will take them. */
const LEASE_POOL = Math.max(0, Math.floor(Number(process.env.AFK_MAC_LEASE_POOL ?? "1")) || 0);

/** The roles a Mac holds (AFK-1005), the hub's names for them. */
export const ROLES = ["vm", "simulator", "device", "peripheral"] as const;

/** This Mac's roles from `AFK_MAC_ROLES` ("simulator,peripheral"): every role where it names none. Unknown names are refused. */
export function rolesFrom(v: string | undefined): (typeof ROLES)[number][] {
  const named = (v ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  if (named.length === 0) return [...ROLES];
  const unknown = named.filter((r) => !(ROLES as readonly string[]).includes(r));
  if (unknown.length > 0) throw new Error(`AFK_MAC_ROLES names ${unknown.join(", ")}: a Mac's roles are ${ROLES.join(", ")}`);
  return ROLES.filter((r) => named.includes(r));
}

/** A command as a lease user, through sudo, or as this agent where it names none. sudo never prompts (`-n`): a missing sudoers line fails at once. */
export function asUser(user: string | null | undefined, file: string, args: string[]): { file: string; args: string[] } {
  return user ? { file: buildTools.sudo, args: ["-n", "-u", user, "-H", file, ...args] } : { file, args };
}

// ── Builds as a build user (AFK-2409) ───────────────────────────────────────
//
// A build or test runs code from its repo: its steps, its package managers'
// install scripts and plugins, Xcode's build phases. As this agent that code
// could read the Mac's token and the door's certificate, and with them every
// client's repos. So on a Mac with the root helper, every command of a
// build's runs as its repo's build user through `lease-run exec`, a lease
// user that holds nothing of this agent's: the checkout, the steps,
// xcodebuild, swift test, xcresulttool and the copy of what it made. This
// agent keeps the fetch, which needs the token, and hands the commit over as
// a git bundle in the user's staging directory. Where there is no helper
// (afk's own Mac, a personal Mac), it runs as this agent, as ever.

/** What a build's command is told: the variables named, and nothing else where it runs as its build user. */
export type BuildEnv = Record<string, string | undefined>;

/** Where a build or test runs: its slot, checkout and DerivedData, in this agent's `$AFK_HOME/mac/slots` or in the build user's home. */
export interface BuildShell {
  /** The build user, or null where it runs as this agent. */
  user: LeaseUser | null;
  slotDir: string;
  checkout: string;
  derived: string;
}

/** A job's slot as this agent's, or as its repo's build user's: `~/slot-<n>`, one repo's alone, so nothing names the repo inside it. */
export function buildShell(user: LeaseUser | null, slot: number, repo: { slug: string; name: string }, work = WORK): BuildShell {
  if (!user) {
    const slotDir = path.join(work, "slots", `build-${slot}`);
    return { user, slotDir, checkout: path.join(slotDir, "src", repo.slug, repo.name), derived: path.join(slotDir, "DerivedData", `${repo.slug}-${repo.name}`) };
  }
  const slotDir = path.join(user.home, `slot-${slot}`);
  return { user, slotDir, checkout: path.join(slotDir, "src"), derived: path.join(slotDir, "DerivedData") };
}

/**
 * A command of a build's, as its build user or as this agent (AFK-2409). As
 * the build user, sudo's argv names only `lease-run exec`, and the command,
 * its directory and its environment are `line`, stdin's first line: `ps`
 * shows any user a command line, and a test's environment may carry what
 * its session passed. Only the variables named go: none of this agent's.
 */
export function buildCommand(user: string | null, file: string, args: string[], cwd: string, env: BuildEnv): { file: string; args: string[]; line: string | null } {
  if (!user) return { file, args, line: null };
  const named: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") named[k] = v;
  return { file: buildTools.sudo, args: ["-n", "-u", user, "-H", buildTools.leaseRun(), "exec"], line: JSON.stringify({ argv: [file, ...args], cwd, env: named }) };
}

/** sudo and `lease-run` for a build's commands and a lease's recordings, which the suite stands in for, since it can't make users (as it does docker with AFK_DOCKER). */
export const buildTools = { sudo: "/usr/bin/sudo", leaseRun: (): string => leaseRun() };

/** A build's command started, in a process group of its own, stdout and stderr piped; `input` is its stdin. sudo itself gets none of this agent's environment, whatever its env_keep says. */
export function spawnIn(user: string | null, file: string, args: string[], opts: { cwd: string; env: BuildEnv; input?: string | Buffer }): ChildProcess {
  const c = buildCommand(user, file, args, opts.cwd, opts.env);
  const child = spawn(c.file, c.args, c.line === null ? { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] } : { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } as unknown as NodeJS.ProcessEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => {});
  if (c.line !== null) child.stdin!.write(`${c.line}\n`);
  child.stdin!.end(opts.input ?? "");
  return child;
}

/** A build's command run to its end: its stdout, or its stderr as the error. */
export function runIn(user: string | null, file: string, args: string[], opts: { cwd: string; env: BuildEnv; input?: string | Buffer; timeout?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnIn(user, file, args, opts);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    child.stdout!.on("data", (d: Buffer) => {
      size += d.length;
      if (size <= CHILD_OUTPUT_BYTES) out.push(d);
    });
    child.stderr!.on("data", (d: Buffer) => err.push(d));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {
        // Gone.
      }
    }, opts.timeout ?? 300_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(new Error((Buffer.concat(err).toString("utf8").trim() || `${path.basename(file)} exited ${code}`).slice(-4000)));
    });
  });
}

/**
 * A tree removed by a child `rm -rf`, with no shell (AFK-2551), as the
 * server's removeTree does (AFK-2293): a recursive `rmSync` of a DerivedData
 * holds this agent's one thread, and every lease, tunnel and poll with it.
 */
export async function removeTree(at: string): Promise<void> {
  await run("/bin/rm", ["-rf", "--", at], { timeout: 900_000 });
}

/** A name a tree is brought out under: one component, never `.`, `..` or a path. */
function outName(name: string): void {
  if (!name || name.includes("/") || name === "." || name === "..") throw new Error(`${name.slice(0, 80)} is not a name to bring out`);
}

/**
 * Open a file that code this agent doesn't trust could have changed
 * (AFK-2551): without following a link, without blocking, since a FIFO put
 * in its place would hold this agent's one thread on `open` and every lease,
 * tunnel and poll with it, and only where it is a plain file, and that
 * user's where `uid` is named. `what` says where it is, for the refusal.
 */
export function openUntrusted(file: string, what: string, uid?: number): number {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${path.basename(file)} ${what} is a link, so it is not read`);
    throw e;
  }
  const s = fstatSync(fd);
  if (!s.isFile() || (uid !== undefined && s.uid !== uid)) {
    closeSync(fd);
    throw new Error(`${path.basename(file)} ${what} is not ${uid === undefined ? "a file" : "a file its lease user wrote"}, so it is not read`);
  }
  return fd;
}

/** One tar from `source` unpacked into `into`, with bsdtar's default refusals of absolute paths, `..` and writing through a link. */
async function untar(source: Readable, into: string, name: string, from: string, tar: string, also: Promise<number> = Promise.resolve(0), errors: string[] = []): Promise<void> {
  mkdirSync(into, { recursive: true });
  const to = spawn(tar, ["-xf", "-", "-C", into, name], { stdio: ["pipe", "ignore", "pipe"] });
  to.stderr!.on("data", (d: Buffer) => errors.push(d.toString()));
  to.stdin!.on("error", () => {});
  // A read that fails ends tar's input, so tar fails rather than waits.
  source.on("error", (e) => { errors.push(e.message); to.stdin!.destroy(); });
  source.pipe(to.stdin!);
  const ended = new Promise<number>((resolve) => {
    to.on("close", (c) => resolve(c ?? 1));
    to.on("error", () => resolve(127));
  });
  const [a, b] = await Promise.all([also, ended]);
  if (a !== 0 || b !== 0) throw new Error(`bringing ${name} out of ${from} failed: ${errors.join("").trim().slice(-2000)}`);
}

/**
 * The one rule for what code this agent doesn't trust made, once it is here
 * (AFK-2551): kept only where it is a real folder or file of its name, never
 * a link, and a folder only where no link in it leads out of itself or to
 * nothing (`linkOutOf`), since this agent reads, signs and sends inside it,
 * and `send` would follow a link to whatever it names, the Mac's token among
 * them. Nor where anything in it is not a file, folder or link
 * (`notFileOrFolder`): a FIFO, socket or device would hold whatever reads it
 * (plutil, codesign, an export with the job's keychain open) waiting
 * (AFK-2503). Every place's bring-out ends here.
 */
export async function keptOnly(at: string, kind: "dir" | "file", from: string): Promise<string> {
  const name = path.basename(at);
  const st = lstatSync(at);
  let why: string | null = null;
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    why = `as a ${st.isSymbolicLink() ? "link" : "something else"}, not a ${kind === "dir" ? "folder" : "file"}`;
  } else if (kind === "dir") {
    const out = linkOutOf(at);
    if (out) why = `holding a link out of itself (${path.relative(at, out)})`;
    const odd = out ? null : notFileOrFolder(at);
    if (odd) why = `holding something that is not a file, folder or link (${path.relative(at, odd)})`;
  }
  if (!why) return at;
  // Moved aside at once, so nothing reads it, then removed; rm never follows a link.
  const aside = `${at}.refused-${randomBytes(6).toString("hex")}`;
  renameSync(at, aside);
  await removeTree(aside).catch((e: Error) => log(`removing ${aside}:`, e.message));
  throw new Error(`${name} came out of ${from} ${why}, so it is not kept`);
}

/**
 * Copy what a build user made out to this agent's own `into` (AFK-2409): the
 * user tars it, and this agent unpacks it and keeps it by the bring-out rule
 * (`keptOnly`).
 */
export async function copyOut(user: string, dir: string, name: string, into: string, cwd: string, env: BuildEnv, kind: "dir" | "file" = "dir", tar = "/usr/bin/tar"): Promise<string> {
  outName(name);
  const from = spawnIn(user, "/usr/bin/tar", ["-cf", "-", "-C", dir, name], { cwd, env });
  const errors: string[] = [];
  from.stderr!.on("data", (d: Buffer) => errors.push(d.toString()));
  const made = new Promise<number>((resolve) => {
    from.on("close", (code) => resolve(code ?? 1));
    from.on("error", () => resolve(127));
  });
  await untar(from.stdout!, into, name, "the build user's slot", tar, made, errors);
  return keptOnly(path.join(into, name), kind, "the build");
}

// ── Builds in VMs (AFK-1682) ────────────────────────────────────────────────
//
// On a VM host a build or test runs in a throwaway macOS VM, cloned from a
// golden image for the job and deleted when it ends, so nothing of a repo's
// runs on the host at all: not as a person, this agent or a build user. The
// VMs are the VM runner's (`mac-agent/vm-runner.mts`), which runs in
// afk-console's GUI session, since Virtualization.framework starts a VM only
// from one; this agent asks it on its socket, and never runs Tart. This agent
// keeps the fetch, which needs the Mac's token, and hands the commit in as a
// git bundle on the job's read-only mount. What the VM made comes back as one
// tar on its writable mount, untrusted. Signing is this agent's, on the host,
// after the VM has gone: no key ever enters a VM.

// ── Journeys on the simulator (AFK-1858) ──────────────────────────────────

/**
 * A journey run, inside its place: a fresh simulator of the device type
 * named, in the job's own set; the app installed; afk's idb companion on a
 * socket beside it, and Appium where asked; then the product's command, as
 * a step runs, told where each is. Its exit is the command's. The device and
 * what was started for it go when it ends, however it ends.
 *
 * A recording (AFK-1864, `AFK_RECORD_OUT` set) also starts afk's
 * `simtaps.mjs` from the kit: it records the device's screen into the out
 * directory, and takes the job's companion socket itself, passing every RPC
 * on to the companion, which then listens inside a directory only the
 * place's user can enter, and logging each tap. The sound of the device's
 * processes is tapped by `aptap.mjs` where this Mac grants it. The command
 * runs with afk's Playwright preload and its blob report into the out
 * directory. The recorder is stopped, so its file is finished, before the
 * device goes.
 */
export const JOURNEY_SCRIPT = String.raw`set -o pipefail
set_dir="$AFK_SIM_SET"
sock="$AFK_JOURNEY_SOCKET"
rec_out="$AFK_RECORD_OUT"
udid=""
companion=""
appium=""
recorder=""
sound=""
inner=""
finish() {
  [ -n "$appium" ] && kill "$appium" 2>/dev/null
  if [ -n "$sound" ]; then kill -INT "$sound" 2>/dev/null; wait "$sound" 2>/dev/null; fi
  if [ -n "$recorder" ]; then kill -TERM "$recorder" 2>/dev/null; wait "$recorder" 2>/dev/null; fi
  [ -n "$companion" ] && kill "$companion" 2>/dev/null
  if [ -n "$udid" ]; then
    xcrun simctl --set "$set_dir" shutdown "$udid" >/dev/null 2>&1
    xcrun simctl --set "$set_dir" delete "$udid" >/dev/null 2>&1
  fi
  rm -f "$sock"
  [ -n "$inner" ] && rm -rf "$inner"
}
trap finish EXIT
trap 'exit 143' TERM INT
rm -rf "$set_dir" && mkdir -p "$set_dir" || exit 1
udid=$(xcrun simctl --set "$set_dir" create afk-journey "$AFK_SIM_DEVICE")
[ -n "$udid" ] || { echo "✗ no $AFK_SIM_DEVICE simulator could be made"; exit 1; }
xcrun simctl --set "$set_dir" boot "$udid" || exit 1
xcrun simctl --set "$set_dir" bootstatus "$udid" -b >/dev/null || exit 1
xcrun simctl --set "$set_dir" install "$udid" "$AFK_APP" || exit 1
echo "  $AFK_SIM_DEVICE ($udid) booted, $(basename "$AFK_APP") installed"
rm -f "$sock"
companion_sock="$sock"
if [ -n "$rec_out" ]; then
  inner="$sock.d"
  rm -rf "$inner" && mkdir -m 700 "$inner" || exit 1
  companion_sock="$inner/c.sock"
fi
"$AFK_IDB_COMPANION_BIN" --udid "$udid" --device-set-path "$set_dir" --grpc-domain-sock "$companion_sock" >"$set_dir/companion.log" 2>&1 &
companion=$!
for _ in $(seq 1 120); do
  [ -S "$companion_sock" ] && break
  kill -0 "$companion" 2>/dev/null || break
  sleep 0.5
done
[ -S "$companion_sock" ] || { echo "✗ idb's companion didn't start: $(tail -c 400 "$set_dir/companion.log")"; exit 1; }
inspector=""
pid=$(ps -axo pid=,args= | awk -v d="/$udid/data/" '$2 ~ /launchd_sim$/ && index($0, d) { print $1; exit }')
[ -n "$pid" ] && inspector=$(lsof -a -p "$pid" -Fn 2>/dev/null | sed -n 's/^n\(.*\/com\.apple\.webinspectord_sim\.socket\)$/\1/p' | head -n 1)
if [ -n "$rec_out" ]; then
  rm -rf "$rec_out" && mkdir -p "$rec_out" || exit 1
  "$AFK_RECORD_NODE" "$AFK_RECORD_KIT/simtaps.mjs" "$set_dir" "$udid" "$rec_out" "$sock" "$companion_sock" >"$set_dir/simtaps.log" 2>&1 &
  recorder=$!
  for _ in $(seq 1 120); do
    grep -q "simtaps: ready" "$set_dir/simtaps.log" 2>/dev/null && break
    kill -0 "$recorder" 2>/dev/null || break
    sleep 0.5
  done
  grep -q "simtaps: ready" "$set_dir/simtaps.log" 2>/dev/null || { echo "✗ the simulator's recording didn't start: $(tail -c 400 "$set_dir/simtaps.log")"; exit 1; }
  echo "  recording $AFK_SIM_DEVICE, and its taps at $sock"
  if [ -n "$pid" ]; then
    AFK_HOME="$set_dir/aptap" "$AFK_RECORD_NODE" "$AFK_RECORD_KIT/aptap.mjs" "$rec_out/sound.wav" "$pid" >"$rec_out/aptap.log" 2>&1 &
    sound=$!
  fi
fi
appium_url=""
if [ -n "$AFK_APPIUM_SCRIPT" ]; then
  caps=$(printf '%s' "$AFK_APPIUM_CAPS" | sed "s/__AFK_UDID__/$udid/g")
  APPIUM_HOME="$AFK_APPIUM_HOME" "$AFK_NODE" "$AFK_APPIUM_SCRIPT" --address 127.0.0.1 --port "$AFK_APPIUM_PORT" --default-capabilities "$caps" >"$set_dir/appium.log" 2>&1 &
  appium=$!
  for _ in $(seq 1 240); do
    curl -fsS "http://127.0.0.1:$AFK_APPIUM_PORT/status" >/dev/null 2>&1 && appium_url="http://127.0.0.1:$AFK_APPIUM_PORT" && break
    kill -0 "$appium" 2>/dev/null || break
    sleep 0.5
  done
  [ -n "$appium_url" ] || { echo "✗ Appium didn't start: $(tail -c 400 "$set_dir/appium.log")"; exit 1; }
fi
said="  idb's companion at $sock"
[ -n "$inspector" ] && said="$said, its web inspector at $inspector"
[ -n "$appium_url" ] && said="$said, Appium at $appium_url"
echo "$said"
run="$AFK_JOURNEY_RUN"
if [ -n "$rec_out" ]; then
  # Quoted, as NODE_OPTIONS takes a path with spaces: a VM's kit is at /Volumes/My Shared Files/in/afk-kit.
  preload="--require \"$AFK_RECORD_KIT/preload.cjs\""
  if [ -n "$NODE_OPTIONS" ]; then preload="$NODE_OPTIONS $preload"; fi
  export NODE_OPTIONS="$preload" AFK_KIT_OUT="$rec_out" PLAYWRIGHT_BLOB_OUTPUT_DIR="$rec_out/blob"
fi
unset AFK_JOURNEY_RUN AFK_JOURNEY_SOCKET AFK_IDB_COMPANION_BIN AFK_APPIUM_SCRIPT AFK_APPIUM_HOME AFK_APPIUM_PORT AFK_APPIUM_CAPS AFK_NODE AFK_SIM_DEVICE AFK_RECORD_OUT AFK_RECORD_KIT AFK_RECORD_NODE
export AFK_SIM_UDID="$udid" IDB_COMPANION="$sock" AFK_SIM_INSPECTOR="$inspector" APPIUM_URL="$appium_url"
echo
echo "▸ $run"
/bin/bash -lc "$run"
`;

/** What the journey script is told by afk, besides the run's own environment: never what the command sees, which the script narrows to the run's names. */
export function journeyEnv(o: {
  jobId: string;
  run: string;
  device: string;
  set: string;
  app: string;
  bundleId: string | null;
  companion: string;
  appium: { node: string; script: string; home: string; caps: string; port: number } | null;
  /** A recording's (AFK-1864): the kit's directory in the place, the node that runs it, and where what it records goes. */
  record?: { kit: string; node: string; out: string } | null;
}): Record<string, string> {
  return {
    ...(o.record ? { AFK_RECORD_KIT: o.record.kit, AFK_RECORD_NODE: o.record.node, AFK_RECORD_OUT: o.record.out } : {}),
    AFK_JOURNEY_RUN: o.run,
    AFK_JOURNEY_SOCKET: journeySocket(o.jobId),
    AFK_SIM_DEVICE: o.device,
    AFK_SIM_SET: o.set,
    AFK_APP: o.app,
    AFK_APP_BUNDLE_ID: o.bundleId ?? "",
    AFK_IDB_COMPANION_BIN: o.companion,
    ...(o.appium
      ? { AFK_NODE: o.appium.node, AFK_APPIUM_SCRIPT: o.appium.script, AFK_APPIUM_HOME: o.appium.home, AFK_APPIUM_CAPS: o.appium.caps, AFK_APPIUM_PORT: String(o.appium.port) }
      : {}),
  };
}

/** What `job-compose.ts` is told, in its place (AFK-3651): what to read and where to write, the journey's test and surfaces, how the run ended, and its tools. */
export function composeEnv(
  spec: { test: { file: string; name: string }; browser: string | null; simulator: string | null },
  o: { record: string; composed: string; passed: boolean; tools: ComposeTools },
): Record<string, string> {
  return {
    AFK_COMPOSE_RECORD: o.record,
    AFK_COMPOSE_OUT: o.composed,
    AFK_COMPOSE_TEST: JSON.stringify({ file: spec.test.file, name: spec.test.name }),
    AFK_COMPOSE_LABELS: JSON.stringify({ browser: spec.browser, simulator: spec.simulator }),
    AFK_COMPOSE_PASSED: o.passed ? "1" : "0",
    AFK_COMPOSE_FFMPEG: o.tools.ffmpeg,
    AFK_COMPOSE_SHARP: o.tools.sharp,
  };
}

/** A journey's companion socket: short, since a socket's path must fit in 104 bytes, and the job's own. */
export function journeySocket(jobId: string): string {
  return `/tmp/afkj-${safeJobId(jobId).replace(/[^0-9a-z]/gi, "").slice(0, 12)}.sock`;
}

/** What a place gives a journey run to start beside its simulator. */
export interface JourneyTools {
  companion: string;
  /** The node a recording's kit runs on (AFK-1864): this agent's on the host, the image's in a VM. */
  node: string;
  appium: { node: string; script: string; home: string; wda: string } | null;
  /** What a recording is composed with in the job (AFK-3651), where it is one. */
  compose: ComposeTools | null;
}

/** What composes a recording in its job (AFK-3651): the folder its ffmpeg is in, and the one sharp is installed under. */
export interface ComposeTools {
  ffmpeg: string;
  sharp: string;
}

/** The host's pinned idb companion a VM's journey takes in: setup-mac-host.sh's in /opt/afk where there is one, else this agent's own. */
function journeyCompanionDir(): string {
  const shared = path.join(LEASE_TOOLS, `idb-companion-${IDB_COMPANION_VERSION}`);
  return existsSync(path.join(shared, "idb_companion")) ? shared : path.join(AFK_HOME, "tools", `idb-companion-${IDB_COMPANION_VERSION}`);
}

/** Where a journey's report is kept on this Mac for afk to fetch (AFK-1858), two days as a result bundle is. */
export function keptReport(jobId: string): string {
  return path.join(WORK, "results", `${safeJobId(jobId)}.report`);
}

/**
 * Where a journey's recording is kept on this Mac for afk to fetch, as its
 * job composed it (AFK-3651): a folder of the clip and what the run came to,
 * sent as a recording's bundle. What the run itself left never leaves its
 * place.
 */
export function keptComposed(jobId: string): string {
  return path.join(WORK, "results", `${safeJobId(jobId)}.composed`);
}

/** The kit's files a recording may be given (AFK-1864): plain names, each one afk's journey-kit.ts sends. */
export const KIT_NAMES = new Set([
  "preload.cjs",
  "cursor.js",
  "pace.cjs",
  "rec.cjs",
  "simtaps.mjs",
  "aptap.mjs",
  "aptap.swift",
  // What composes the clip in the job (AFK-3651), journey-kit.ts's COMPOSE_FILES.
  "job-compose.ts",
  "journey-blob.ts",
  "journey-test.ts",
  "still-blob.ts",
  "clip-core.ts",
  "clip-layout.ts",
  "remove-tree.ts",
  "work-class.ts",
]);

/** A recording's kit as afk sent it, each a name `KIT_NAMES` knows, or why not. */
export function kitFiles(kit: unknown): [string, string][] {
  if (!kit || typeof kit !== "object") throw new Error("afk sent no kit for this recording");
  const files = Object.entries(kit as Record<string, unknown>);
  for (const [name, text] of files) {
    if (!KIT_NAMES.has(name) || typeof text !== "string") throw new Error(`${name.slice(0, 60)} is not a file of afk's kit`);
  }
  for (const need of ["preload.cjs", "simtaps.mjs", "job-compose.ts"]) if (!files.some(([n]) => n === need)) throw new Error(`afk's kit came without ${need}`);
  return files as [string, string][];
}

/** Where setup prepares a VM host: the VM runner's directory (AFK-1682). */
export const VM_ROOT = process.env.AFK_VM_ROOT ?? "/Users/Shared/afk-vm";
/** The VM runner's socket. The served agent can't import its value, so both name it (wire.test.ts pins them equal). */
export const VM_SOCKET = path.join(VM_ROOT, "runner.sock");
/** The most one request line to the VM runner may hold, in characters, as the runner takes it. The served agent can't import its value, so both name it (vm.test.ts pins them equal). */
export const VM_REQUEST_MAX = 1024 * 1024;
/** The VM runner's protocol this agent speaks: a runner of another version, or lacking a verb, is not used. */
export const VM_RUNNER_VERSION = 2;
/** Apple's licence lets a Mac run two macOS VMs at once, and Virtualization.framework refuses a third. */
export const VM_SLOTS = 2;
/** Inside the VM: its user's home (Cirrus Labs' images' `admin`), the job's mounts, and where the job works. */
export const VM_HOME = "/Users/admin";
const VM_MOUNTS = "/Volumes/My Shared Files";
export const VM_PATH = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const VM_SRC = path.posix.join(VM_HOME, "src");
const VM_DERIVED = path.posix.join(VM_HOME, "DerivedData");
const VM_RESULTS = path.posix.join(VM_HOME, "results");
const VM_IN = path.posix.join(VM_MOUNTS, "in");
const VM_OUT = path.posix.join(VM_MOUNTS, "out");
/** A recording's kit, on the VM's read-only mount (AFK-1864), and the ffmpeg and sharp its clip is composed with there (AFK-3651). */
const VM_KIT = "afk-kit";
/** Where a VM finds the paths its landing changes on its read-only mount (AFK-3257). */
const VM_CHANGED = "afk-changed-paths";
const VM_FFMPEG = "afk-ffmpeg";
const VM_SHARP = "afk-sharp";

/** Whether a VM runner's hello is one this agent can use: null, or why not. What it must speak is `VM_HOST_NEEDS`. */
export function vmRunnerProblem(hello: Partial<VmHello> | null): string | null {
  if (!hello) return "its VM runner did not answer";
  if (hello.version !== VM_RUNNER_VERSION) return `its VM runner speaks version ${String(hello.version)}, and this agent ${VM_RUNNER_VERSION}: run scripts/setup-mac-host.sh again`;
  const lacks = (VM_HOST_NEEDS.vmRunner ?? []).filter((v) => !hello.verbs?.includes(v));
  if (lacks.length > 0) return `its VM runner lacks ${lacks.join(", ")}: run scripts/setup-mac-host.sh again`;
  if (!hello.images?.length) return "it has no golden image (afk-xcode-<version>): run scripts/setup-mac-host.sh with --vm-image";
  return null;
}

// ── What a Mac's helpers can do (AFK-2550) ──────────────────────────────────
//
// This agent works through siblings that setup-mac-host.sh installs from a
// checkout and never upgrades with it: the root helper, lease-run and, on a
// VM host, the VM runner. Each answers `hello` with its version and verbs,
// and the helper and the runner with when they started. What each of this
// Mac's roles needs of them is one table, `ROLE_NEEDS`. So on a Mac whose
// setup declares the helper, a sibling that is silent or too old for a role
// fails that role closed, saying why, and the hello's `unready` tells the
// hub, whose placement skips the role. A declared Mac never builds or leases
// as this agent (AFK-2568).

/** Where setup declares that this Mac runs the root helper (AFK-2568): the helper's LaunchDaemon, root's, which only setup writes. */
export const HELPER_PLIST = process.env.AFK_MAC_HELPER_PLIST ?? "/Library/LaunchDaemons/com.laurence79.afk.mac-helper.plist";
/** The helper's protocol and lease-run's that this agent speaks. The served agent can't import theirs, so each file names it (wire.test.ts pins them equal). */
export const HELPER_VERSION = 1;
export const LEASE_RUN_VERSION = 1;

export type Sibling = "helper" | "leaseRun" | "vmRunner";
type MacRoleName = (typeof ROLES)[number];

/** What a sibling said to `hello`, or why nothing it said can be used. */
export type SiblingSeen = { hello: { version: number; verbs: string[]; startedAt?: string } } | { problem: string };

/**
 * What each role needs of each sibling on a Mac with the root helper: a
 * build runs as its repo's build user through `lease-run exec` (AFK-2409),
 * and a simulator lease as its session's lease user, with its Appium, web
 * inspector and recordings through lease-run, and its clipboard through the
 * helper (AFK-1005, AFK-1762, AFK-2687, AFK-2688). A device or peripheral role needs none of them. On a
 * VM host the VM role needs `VM_HOST_NEEDS` besides.
 */
export const ROLE_NEEDS: Record<MacRoleName, Partial<Record<Sibling, readonly string[]>>> = {
  vm: { helper: ["create", "allow", "size", "reset", "delete", "list"], leaseRun: ["exec"] },
  simulator: { helper: ["create", "allow", "reset", "delete", "list", "pasteboard"], leaseRun: ["appium", "inspector", "simctl"] },
  device: {},
  peripheral: {},
};
/** What a VM host's builds need besides (AFK-1682): the helper's VM fence, and a runner that clones, runs and deletes them. */
export const VM_HOST_NEEDS: Partial<Record<Sibling, readonly string[]>> = {
  helper: ["vmfence"],
  vmRunner: ["hello", "clone", "run", "exec", "delete", "list", "egress"],
};
/** Why a Mac with no root helper takes no build or simulator lease (AFK-9550), in words its person can act on. */
export const NO_HELPER =
  "this Mac runs no root helper, so its builds and simulators would run in this macOS account: run scripts/setup-mac-host.sh, or join it again with --roles device,peripheral";
/** Whether this agent is a Do's environment's, in its throwaway VM (AFK-9550): the environment names its Mac, and the kernel says it runs in a VM. */
export function vmGuest(envMac: string | undefined, vmmPresent: string): boolean {
  return !!envMac && vmmPresent.trim() === "1";
}
/** What lease users need of the helper before this agent takes them up at all. */
const HELPER_BASE = ["hello", "create", "allow", "reset", "delete", "list"];

const SIBLING_NAMES: Record<Exclude<Sibling, "vmRunner">, string> = { helper: "root helper", leaseRun: "lease-run" };
const SIBLING_VERSIONS: Record<Exclude<Sibling, "vmRunner">, number> = { helper: HELPER_VERSION, leaseRun: LEASE_RUN_VERSION };

/** Whether what the helper or lease-run said serves these verbs: null, or why not. Older than this agent is too old; newer adds verbs, never takes them away. */
export function siblingProblem(sibling: Exclude<Sibling, "vmRunner">, seen: SiblingSeen | undefined, needs: readonly string[]): string | null {
  const name = SIBLING_NAMES[sibling];
  if (!seen) return `its ${name} has not been asked yet`;
  if ("problem" in seen) return seen.problem;
  const { version, verbs } = seen.hello;
  if (!(version >= SIBLING_VERSIONS[sibling])) return `its ${name} speaks version ${String(version)}, older than this agent's ${SIBLING_VERSIONS[sibling]}: run scripts/setup-mac-host.sh again`;
  const lacks = needs.filter((v) => !verbs.includes(v));
  return lacks.length > 0 ? `its ${name} lacks ${lacks.join(", ")}: run scripts/setup-mac-host.sh again` : null;
}

/**
 * Why each of these roles can't run here, through `ROLE_NEEDS`: `seen` is
 * empty on a Mac whose setup declares no helper, where a role that needs the
 * helper fails closed (AFK-9550), since its builds and leases would run in a
 * person's own macOS account; `vm` is a VM host's runner's problem, or
 * undefined where builds don't run in VMs. A role that is ready is left out.
 * A board's own Mac, and a Do's environment's VM, ask none of this (`unready`).
 */
export function roleProblems(roles: readonly MacRoleName[], seen: Partial<Record<"helper" | "leaseRun", SiblingSeen>>, declared: boolean, vm?: string | null): Partial<Record<MacRoleName, string>> {
  const out: Partial<Record<MacRoleName, string>> = {};
  for (const role of roles) {
    const needs = ROLE_NEEDS[role];
    if (!declared) {
      if (needs.helper?.length) out[role] = NO_HELPER;
      continue;
    }
    const extra = role === "vm" && vm !== undefined ? VM_HOST_NEEDS : {};
    for (const sibling of ["helper", "leaseRun"] as const) {
      const verbs = [...(needs[sibling] ?? []), ...(extra[sibling] ?? [])];
      if (verbs.length === 0) continue;
      const why = siblingProblem(sibling, seen[sibling], ["hello", ...verbs]);
      if (why) {
        out[role] = why;
        break;
      }
    }
    if (!out[role] && role === "vm" && vm) out[role] = vm;
  }
  return out;
}

// ── The host's upkeep (AFK-2892) ───────────────────────────────────────────
//
// On a Mac host set up with `--upkeep`, a root LaunchDaemon that setup
// installs moves the helper, lease-run and the VM runner to the commit the hub
// runs. Before it reloads them it drains this Mac: it writes `UPKEEP_DRAIN`,
// naming the commit, and this agent then fails every role that needs them
// closed, so the hub places nothing new here, and refuses one itself. Once
// this agent runs nothing, it says so in `UPKEEP_IDLE`, naming the same commit,
// and the upkeep runs setup. What the last run did is in `UPKEEP_RESULT`, and a
// failure reaches the Macs card as the hello's `unready.upkeep`.

/** Root's, while the host's upkeep drains this Mac: the commit it moves the root parts to. */
export const UPKEEP_DRAIN = process.env.AFK_HOST_UPKEEP_DRAIN ?? "/var/run/afk-host-upkeep";
/** Root's, in this agent's group, mode 640: what the last upkeep run did. */
export const UPKEEP_RESULT = process.env.AFK_HOST_UPKEEP_RESULT ?? "/var/run/afk-host-upkeep.json";
/** This agent's: the drain's commit, once this agent runs nothing under it. The upkeep reads it only to know when to run. */
export const UPKEEP_IDLE = path.join(AFK_HOME, "mac-agent", "upkeep-idle");

/** What an upkeep run leaves in `UPKEEP_RESULT`. */
export type UpkeepResult = { commit: string; ok: boolean; retry?: boolean; at: string; lines: string[] };

const COMMIT = /^[0-9a-f]{7,40}$/;

/** The commit the host's upkeep is draining this Mac for, from `UPKEEP_DRAIN`'s words; null where it drains nothing. */
export function upkeepDraining(said: string | null): string | null {
  const commit = said?.trim() ?? "";
  return COMMIT.test(commit) ? commit : null;
}

/**
 * Why the host's upkeep holds each role back: every role that needs the
 * helper or lease-run while it drains for `drain`, and `upkeep` where its last
 * run failed, with its last lines. Nothing where it drains nothing and its
 * last run passed, or where the result can't be read.
 */
export function upkeepProblems(roles: readonly MacRoleName[], drain: string | null, result: unknown): Partial<Record<MacRoleName | "upkeep", string>> {
  const out: Partial<Record<MacRoleName | "upkeep", string>> = {};
  if (drain) {
    for (const role of roles.filter(needsRootParts)) out[role] = `its root parts are moving to afk ${drain.slice(0, 12)} by the host's upkeep, so it takes no new job until they have`;
  }
  const failed = upkeepFailed(result);
  if (failed) out.upkeep = failed;
  return out;
}

/** Whether a role needs the helper or lease-run, which the host's upkeep moves. */
function needsRootParts(role: MacRoleName): boolean {
  const needs = ROLE_NEEDS[role];
  return Boolean(needs.helper?.length || needs.leaseRun?.length);
}

/** " at <minute> UTC" for a run's time, or nothing where it isn't one. */
function whenFailed(at: unknown): string {
  const t = typeof at === "string" ? Date.parse(at) : NaN;
  return Number.isNaN(t) ? "" : ` at ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What the upkeep's result says of a failed run, or null where it passed or can't be read. */
function upkeepFailed(result: unknown): string | null {
  const r = result as Partial<UpkeepResult> | null;
  if (r?.ok !== false) return null;
  const commit = String(r.commit);
  if (!COMMIT.test(commit)) return null;
  const at = whenFailed(r.at);
  const lines = Array.isArray(r.lines) ? r.lines.filter((l): l is string => typeof l === "string" && l.trim() !== "").slice(-3) : [];
  const next = r.retry === true ? "is tried again at its next run" : "is tried again only at a newer commit";
  const tail = lines.length ? `: ${lines.join(" / ")}` : "";
  return `moving the root parts to afk ${commit.slice(0, 12)} failed${at}, and ${next}${tail}`.slice(0, 300);
}

/** A file's words, or null where it can't be read. */
function readOr(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// ── Whether WebDriverAgent can start on this boot (AFK-5012) ───────────────
//
// On a824f20d every lease's WebDriverAgent exited at launch for a whole boot,
// from 29 Oct to 4 Nov 2026, until a reboot cured it, while the hub went on
// placing `appium: true` leases there. So the agent holds what it last learnt
// of WebDriverAgent on this boot, keyed by the kernel's boot time so that an
// agent started again on the same boot keeps it and a new boot starts afresh.
// While it says WebDriverAgent can't start, the hello's `unready.appium` says
// why, and the hub places the Mac's Appium leases elsewhere or holds them.

/** What a lease's Appium prints when WebDriverAgent never comes up: the XCUITest driver's two failures to launch it. */
export const WDA_FAILED = /Unable to launch WebDriverAgent|Failed to start the preinstalled WebDriverAgent/;

/** How often a Mac whose WebDriverAgent can't start probes it again, and the least gap between probes after a lease's failure. */
export const WDA_REPROBE_MS = 30 * 60_000;
export const WDA_RETRY_MS = 5 * 60_000;
/** The session a probe's lease user is held for, which no session of afk's is named. */
export const WDA_PROBE_SESSION = "afk-wda-probe";
/** How long a probe's session may take WebDriverAgent to start: longer than a first start was ever measured (46 s on 973366b5). */
const WDA_PROBE_LAUNCH_MS = 90_000;

/** What the agent learnt of WebDriverAgent on one boot: `problem` null where it started. */
export type WdaSeen = { boot: string; problem: string | null; at: number };

/** This boot, as the kernel says it: `kern.boottime`'s seconds, the same across every agent started on it. */
export function bootOf(sysctl: string): string | null {
  return /sec\s*=\s*(\d+)/.exec(sysctl)?.[1] ?? null;
}

/** Why WebDriverAgent can't start, as the hello says it: Appium's own words, cut, and when the probe ran. */
export function wdaProblem(said: string, at: Date): string {
  const words = said.replace(/\s+/g, " ").trim().slice(0, 160);
  return `WebDriverAgent didn't start on a probe at ${at.toISOString().slice(11, 16)} UTC (${words}); probed again every 30 minutes`;
}

/** A simulator runtime as `simctl list runtimes -j` lists it, with the device types it can run. */
export type SimRuntime = { platform?: string; version: string; identifier: string; isAvailable?: boolean; supportedDeviceTypes?: { name: string }[] };

/** The iOS runtimes that can be used, in the order a device that names none takes them: those of the default Xcode's major first, newest first (AFK-15312). */
function iosRuntimes(runtimes: SimRuntime[], own: string | null): SimRuntime[] {
  const home = (r: SimRuntime) => (own && majorOf(r.version) === majorOf(own) ? 0 : 1);
  return runtimes
    .filter((r) => r.isAvailable !== false && (r.platform ?? "iOS") === "iOS")
    .sort((a, b) => home(a) - home(b) || newestFirst(a.version, b.version));
}

/** A runtime in words, "iOS 26.5". */
const inWords = (r: SimRuntime): string => `${r.platform ?? "iOS"} ${r.version}`;

/** Whether a runtime in words is the one asked for: "iOS 27.2" is "iOS 27", "27" and "iOS 27.2", as the hub's `runtimeMatches` reads it (lease-runtime-words.test.ts). */
export function isRuntime(have: string, want: string): boolean {
  const [, platform, version] = /^\s*(?:([A-Za-z]+)\s+)?(\S+)\s*$/.exec(want) ?? [];
  const [on, at] = have.split(" ");
  return !!version && (!platform || platform.toLowerCase() === on.toLowerCase()) && versionMatches(at ?? "", version);
}

/**
 * The runtime a fresh device of `deviceType` is made on (AFK-15312): the one
 * named, else one of `own`'s major, this Mac's default Xcode's, else the
 * newest that runs the type. Refused in words where none does.
 */
export function runtimeFor(runtimes: SimRuntime[], deviceType: string, want: string | undefined, own: string | null): SimRuntime {
  const all = iosRuntimes(runtimes, own);
  const named = all.filter((r) => !want || isRuntime(inWords(r), want));
  const has = all.map(inWords).join(", ") || "none";
  if (named.length === 0) throw new Error(`this Mac has no ${want ?? "iOS"} runtime: it has ${has}`);
  const type = deviceType.toLowerCase();
  const runs = named.find((r) => r.supportedDeviceTypes?.some((t) => t.name.toLowerCase() === type) ?? true);
  if (!runs) throw new Error(`${named.map(inWords).join(", ")} can't run an ${deviceType}: this Mac has ${has}`);
  return runs;
}

/**
 * The device a probe makes: the first iPhone in `deviceTypes`, the
 * hello's order, that the runtime a lease gets by default can run, on that runtime. simctl lists
 * device types newest first on Xcode 26, so its last iPhone (an iPhone 6s
 * Plus on a824f20d) had no runtime there, and every probe failed at create.
 */
export function wdaProbeDevice(runtimes: SimRuntime[], deviceTypes: string[], own: string | null): { type: string; runtime: string } | null {
  const runtime = iosRuntimes(runtimes, own)[0];
  const runs = new Set((runtime?.supportedDeviceTypes ?? []).map((t) => t.name));
  const type = deviceTypes.find((x) => /^iPhone/.test(x) && runs.has(x));
  return type ? { type, runtime: runtime.identifier } : null;
}

/** What the agent holds of WebDriverAgent across its own restarts, in a file of its own. */
export class WdaWatch {
  seen: WdaSeen | null = null;
  readonly file: string;
  constructor(file: string) {
    this.file = file;
    try {
      const v = JSON.parse(readFileSync(file, "utf8")) as WdaSeen;
      if (typeof v.boot === "string" && typeof v.at === "number" && (v.problem === null || typeof v.problem === "string")) this.seen = v;
    } catch {
      // Nothing learnt yet.
    }
  }

  /** Why WebDriverAgent can't start on this boot, or null where it can or nothing says otherwise. */
  problem(boot: string | null): string | null {
    return boot && this.seen?.boot === boot ? this.seen.problem : null;
  }

  record(boot: string, problem: string | null, now = Date.now()): void {
    this.seen = { boot, problem: problem ? problem.slice(0, 300) : null, at: now };
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.next`, JSON.stringify(this.seen));
    renameSync(`${this.file}.next`, this.file);
  }
}

/**
 * The golden image a job builds in, of those carrying the Xcode it asks for, or of all where it asks for
 * none: the one of `own`, this Mac's default Xcode (`xcodeFor`), else the newest of its major, else the
 * newest (AFK-15312). So an image of a new major moves no build that doesn't name it.
 */
export function imageFor(images: VmImage[], want: string | undefined, own: string | null): VmImage | null {
  const can = images.filter((i) => !want || versionMatches(i.xcode, want)).sort((a, b) => newestFirst(a.xcode, b.xcode));
  const ofOwn = own ? (can.find((i) => versionMatches(i.xcode, own)) ?? can.find((i) => majorOf(i.xcode) === majorOf(own))) : undefined;
  return ofOwn ?? can[0] ?? null;
}

/**
 * The Xcodes a VM host offers builds: its images', beside the host's own, which its simulators use.
 * Each image is listed even where the host has its Xcode (AFK-5063), since a `tart:` entry is how
 * placement knows a branch's agent can run here in a VM.
 */
export function withImages(xcodes: Xcode[], images: VmImage[]): Xcode[] {
  const out = [...xcodes];
  for (const i of images) if (!out.some((x) => x.path === `tart:${i.name}`)) out.push({ version: i.xcode, path: `tart:${i.name}`, selected: false });
  return out;
}

/**
 * What a hello offers placement (AFK-2550): no slots for a role that can't
 * run, so no build is placed where it would only fail. A VM host's images'
 * Xcodes stay beside the host's own (AFK-1682), since they are what it has:
 * a job that needs one waits for its VMs rather than being refused.
 */
export function offered(slots: { builds: number; sims: number }, xcodes: Xcode[], images: VmImage[] | null, unready: Partial<Record<string, string>>): Pick<MacHello, "buildSlots" | "simSlots" | "xcodes"> {
  return {
    buildSlots: unready.vm ? 0 : slots.builds,
    simSlots: unready.simulator ? 0 : slots.sims,
    xcodes: (images ? withImages(xcodes, images) : xcodes).map((x) => ({ version: x.version, path: x.path, selected: x.selected })),
  };
}

/**
 * What a VM's commands are told of its proxy (AFK-2502): the variables
 * curl, git, npm, pnpm, Node, Ruby and Python take a proxy from, and the
 * host's side of the bridge kept off it, where its forwards listen.
 */
export function vmProxyEnv(proxy: { host: string; port: number }): Record<string, string> {
  const url = `http://${proxy.host}:${proxy.port}`;
  const noProxy = ["localhost", "127.0.0.1", "::1", proxy.host].join(",");
  return { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: noProxy, no_proxy: noProxy, NODE_USE_ENV_PROXY: "1" };
}

/**
 * A VM's system proxy, set once it is up, for what reads no variable:
 * URLSession, so SwiftPM's and Xcode's own downloads. Every network service
 * gets it, with the host's side of the bridge bypassed. The VM's user is an
 * admin with sudo, so the build can undo it, and then reaches nothing: the
 * anchor drops whatever doesn't come through the proxy.
 */
export function systemProxyScript(proxy: { host: string; port: number }): string {
  const h = proxy.host;
  const p = String(proxy.port);
  return [
    "set -e",
    "/usr/sbin/networksetup -listallnetworkservices | /usr/bin/tail -n +2 | /usr/bin/sed 's/^\\*//' | while IFS= read -r s; do",
    `  sudo -n /usr/sbin/networksetup -setwebproxy "$s" ${h} ${p} off`,
    `  sudo -n /usr/sbin/networksetup -setsecurewebproxy "$s" ${h} ${p} off`,
    `  sudo -n /usr/sbin/networksetup -setproxybypassdomains "$s" ${h} localhost 127.0.0.1`,
    "done",
  ].join("\n");
}

/**
 * The domains a VM is refused (AFK-2502): the hub's hostnames it sent, and
 * the one this agent reaches its coordinator on, each with its parent where
 * that is the hub's own (three labels or more), never a registrable domain
 * others share. This is the one place a Mac decides it, and the rule is
 * `hubDomains`'s in cell-agent/gateway.mts, by which a cell's gateway refuses
 * its hub: the served agent is one file of node's own modules and imports
 * nothing of it, so it is mirrored here, and vm.test.ts pins it to the
 * cases hubDomains is tested on.
 */
export function withOwnHosts(refuse: string[], coordinator: string): string[] {
  const hosts = [...refuse];
  try {
    hosts.push(new URL(coordinator).hostname);
  } catch {
    // Not a URL: nothing to add.
  }
  const out = new Set<string>();
  for (const h of hosts) {
    const host = h.toLowerCase().replace(/\.$/, "");
    if (!host.includes(".") || isIP(host)) continue;
    out.add(host);
    const parent = host.split(".").slice(1).join(".");
    if (parent.split(".").length >= 3) out.add(parent);
  }
  return [...out];
}

/** One exec's lines from the VM runner, or another verb's answer. */
type VmLine = { out?: string; err?: string; ok?: unknown; error?: string };

/**
 * Why a request is past what the VM runner takes in one line (`VM_REQUEST_MAX`), counted here before it is
 * sent, or null (AFK-8995). A `run`'s egress list is what grows: the product's and its siblings' entries.
 */
export function vmRequestRefusal(req: VmRequest, length: number): string | null {
  if (length <= VM_REQUEST_MAX) return null;
  if (req.verb === "run") {
    return `the VM's egress list is ${req.egress.allow.length} hosts and ${req.egress.refuse.length} refused domains, ${length} characters as a request, past the ${VM_REQUEST_MAX} the VM runner takes in one: the product's allow-list and its siblings' make most of it`;
  }
  return `the VM runner's ${req.verb} request is ${length} characters, past the ${VM_REQUEST_MAX} it takes in one`;
}

/**
 * One request to the VM runner, one JSON line in and lines back. `output`
 * hears an exec's stdout and stderr as they come. `close` gives the request
 * up, which stops an exec in the VM.
 */
export function askVm(req: VmRequest, output: (s: string, stream: "out" | "err") => void = () => {}, socket = VM_SOCKET): { answer: Promise<unknown>; close: () => void } {
  const line = JSON.stringify(req);
  const refusal = vmRequestRefusal(req, line.length);
  if (refusal) return { answer: Promise.reject(new Error(refusal)), close: () => {} };
  const conn = connect(socket);
  const answer = new Promise<unknown>((resolve, reject) => {
    let buf = "";
    let settled = false;
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${line}\n`));
    conn.on("data", (d: string) => {
      buf += d;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m: VmLine;
        try {
          m = JSON.parse(line) as VmLine;
        } catch {
          continue;
        }
        if (typeof m.out === "string") output(m.out, "out");
        else if (typeof m.err === "string") output(m.err, "err");
        else if ("ok" in m) {
          settled = true;
          resolve(m.ok);
        } else if (typeof m.error === "string") {
          settled = true;
          reject(new Error(`the VM runner: ${m.error}`));
        }
      }
    });
    conn.on("error", (e) => {
      if (!settled) reject(new Error(`the VM runner: ${e.message}`));
    });
    conn.on("close", () => {
      if (!settled) reject(new Error(`the VM runner did not answer ${req.verb}`));
    });
  });
  return { answer, close: () => conn.destroy() };
}

/**
 * Unpack the one tar a VM left in its job's `out` (AFK-1682) into this
 * agent's own `into`: the file opened by `openUntrusted`, and what arrives
 * kept by the bring-out rule (`keptOnly`).
 */
export async function unpackOut(file: string, name: string, into: string, kind: "dir" | "file" = "dir", tar = "/usr/bin/tar"): Promise<string> {
  outName(name);
  const fd = openUntrusted(file, "the VM left");
  // The stream owns the fd (AFK-2719): tar can be gone while a read of it is
  // still queued, and closed under that read the fd meets EBADF, or EAGAIN
  // where a later open took its number. Destroyed, it closes the fd only once
  // no read is in flight.
  const source = createReadStream("", { fd });
  const closed = new Promise<void>((resolve) => source.once("close", () => resolve()));
  try {
    await untar(source, into, name, "the VM", tar);
  } finally {
    source.destroy();
    await closed;
  }
  return keptOnly(path.join(into, name), kind, "the VM");
}

/**
 * The first link under `root`, walked without following any, that leads out
 * of `root`, or leads nowhere; null where none does. Each link is resolved as
 * the kernel resolves it (realpath), one component at a time through any
 * links on its way, never by its target's text: `s -> .` beside
 * `Info.plist -> s/s/../../etc/hosts` stays inside by text, and reads
 * /etc/hosts.
 */
export function linkOutOf(root: string): string | null {
  const real = realpathSync(root);
  const inside = (p: string) => p === real || p.startsWith(`${real}${path.sep}`);
  const walk = (dir: string): string | null => {
    for (const entry of readdirSync(dir)) {
      const at = path.join(dir, entry);
      const st = lstatSync(at);
      if (st.isSymbolicLink()) {
        let to: string;
        try {
          to = realpathSync(at);
        } catch {
          return at;
        }
        if (!inside(to)) return at;
      } else if (st.isDirectory()) {
        const found = walk(at);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(root);
}

/**
 * The first entry under `root`, walked without following a link, that is
 * not a regular file, a folder or a link: a FIFO, a socket or a device
 * node, which would hold whatever opens it waiting (AFK-2503). Null where
 * there is none. A link is `linkOutOf`'s: one that stays inside leads to an
 * entry this walk reaches by itself.
 */
export function notFileOrFolder(root: string): string | null {
  const walk = (dir: string): string | null => {
    for (const entry of readdirSync(dir)) {
      const at = path.join(dir, entry);
      const st = lstatSync(at);
      if (st.isDirectory()) {
        const found = walk(at);
        if (found) return found;
      } else if (!st.isFile() && !st.isSymbolicLink()) {
        return at;
      }
    }
    return null;
  };
  return walk(root);
}

/**
 * The profile a VM's app is signed with on the host: the one for its bundle
 * id, else a wildcard one covering it, else the material's only profile.
 */
export function profileFor<P extends { bundleId: string | null }>(profiles: P[], bundleId: string): P | null {
  const exact = profiles.find((p) => p.bundleId === bundleId);
  if (exact) return exact;
  const wild = profiles.find((p) => p.bundleId?.endsWith("*") && bundleId.startsWith(p.bundleId.slice(0, -1)));
  if (wild) return wild;
  return profiles.length === 1 ? profiles[0] : null;
}

/** What nested code in an app is signed before the app: its frameworks and dylibs, deepest first. */
export function nestedCode(app: string): string[] {
  const out: string[] = [];
  const frameworks = path.join(app, "Frameworks");
  if (existsSync(frameworks) && lstatSync(frameworks).isDirectory()) {
    for (const f of readdirSync(frameworks).sort()) {
      const at = path.join(frameworks, f);
      if (lstatSync(at).isSymbolicLink()) continue;
      if (f.endsWith(".framework") || f.endsWith(".dylib")) out.push(at);
    }
  }
  return out;
}

/** xcrun as a lease user is named by its path, as the agent's sudoers line names it; as this agent, from PATH, as ever. */
const xcrunFor = (user: string | null | undefined) => (user ? "/usr/bin/xcrun" : "xcrun");

/**
 * A simctl that runs until it is stopped as SIGINT stops it, a recording or a
 * log stream, as a lease user through `lease-run simctl` (AFK-2687): sudo
 * with no pty relays no SIGINT to its command, so the agent sends SIGTERM,
 * which sudo relays and lease-run passes on as SIGINT. As this agent, xcrun
 * itself. `stopWith` is the signal that stops it.
 */
export function simctlUntilStopped(user: string | null | undefined, args: string[]): { file: string; args: string[]; stopWith: NodeJS.Signals } {
  if (!user) return { file: "xcrun", args: ["simctl", ...args], stopWith: "SIGINT" };
  return { file: buildTools.sudo, args: ["-n", "-u", user, "-H", buildTools.leaseRun(), "simctl", ...args], stopWith: "SIGTERM" };
}

/** simctl on a lease's set, as its lease user where it has one. */
function simctlAs(user: string | null | undefined, args: string[], timeout?: number): Promise<string> {
  const c = asUser(user, "/usr/bin/xcrun", ["simctl", ...args]);
  return user ? run(c.file, c.args, { timeout }) : simctl(args, timeout);
}

/** A lease user's own allow-list, besides its session's printers: `AFK_MAC_LEASE_ALLOW`'s addresses, comma-separated, and Apple's 17.0.0.0/8 where it names none. */
export function leaseAllow(v: string | undefined = process.env.AFK_MAC_LEASE_ALLOW): string[] {
  const named = (v ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return named.length > 0 ? named : ["17.0.0.0/8"];
}

/** The runtime a default-set device is on, from `simctl list devices -j`, which keys its devices by runtime. */
export function runtimeOf(json: string, udid: string): string | null {
  const parsed = JSON.parse(json) as { devices?: Record<string, Device[]> };
  for (const [runtime, devices] of Object.entries(parsed.devices ?? {})) if (devices.some((d) => d.udid === udid)) return runtime;
  return null;
}

/** The Xcodes in /Applications, and which of them xcode-select names. */
async function installedXcodes(): Promise<Xcode[]> {
  const selected = (await run("/usr/bin/xcode-select", ["-p"]).catch(() => "")).trim();
  const xcodes: Xcode[] = [];
  for (const app of readdirSync("/Applications").filter((a) => /^Xcode.*\.app$/.test(a))) {
    const at = path.join("/Applications", app);
    // Xcodes.app, xcodes' own window, matches the name and is no Xcode.
    if (!existsSync(path.join(at, "Contents", "Developer"))) continue;
    try {
      const plist = path.join(at, "Contents", "Info.plist");
      const version = (await run("/usr/bin/defaults", ["read", plist, "CFBundleShortVersionString"])).trim();
      xcodes.push({ version, path: at, selected: selected.startsWith(at) });
    } catch {
      // Not an Xcode we can read.
    }
  }
  return xcodes;
}

/** What `leaseDevice` runs simctl with: `sim` as the lease's user on its set, `simctl` as this agent on the default set. */
export interface DeviceMaker {
  set: string;
  /** The lease runs as a lease user, which can't read this agent's default set. */
  asUser: boolean;
  sim: (args: string[], timeout?: number) => Promise<string>;
  simctl: (args: string[], timeout?: number) => Promise<string>;
  /** This Mac's default Xcode's version (`xcodeFor`), whose iOS a device that names none gets. */
  own: string | null;
}

/** The device a lease got, and the iOS it is on in words, null where this Mac no longer has it. */
interface LeasedDevice {
  udid: string;
  name: string;
  runtime: string | null;
  note: string | null;
}

/** The iOS a device is on, in words, refused where a lease names another (AFK-15312). */
function runtimeHeld(runtimes: SimRuntime[], id: string | null, name: string, want: string | undefined): string | null {
  const runtime = runtimes.filter((r) => r.identifier === id).map(inWords)[0] ?? null;
  if (want && !isRuntime(runtime ?? "", want)) throw new Error(`${name} is on ${runtime ?? "an iOS this Mac no longer has"}, not ${want}: name a device_type for a fresh one on it`);
  return runtime;
}

/** The device a lease had before, in its own set. */
async function keptLeaseDevice(spec: LeaseSpec, m: DeviceMaker, runtimes: SimRuntime[]): Promise<LeasedDevice> {
  const listed = await m.sim(["--set", m.set, "list", "devices", "-j"]);
  const kept = parseDevices(listed).find((d) => d.udid === spec.resume);
  if (!kept) throw new Error("the device kept from before is no longer on this Mac");
  return { udid: kept.udid, name: kept.name, runtime: runtimeHeld(runtimes, runtimeOf(listed, kept.udid), kept.name, spec.runtime), note: null };
}

/** A device like `from`, one in this agent's default set: a clone, or for a lease user a fresh one of its type and iOS. */
async function deviceLike(from: string, spec: LeaseSpec, m: DeviceMaker, runtimes: SimRuntime[]): Promise<LeasedDevice> {
  const listed = await m.simctl(["list", "devices", "-j"]);
  const source = pickSource(parseDevices(listed), from);
  if (typeof source === "string") throw new Error(source);
  const { udid, name, deviceTypeIdentifier: type } = source;
  const id = runtimeOf(listed, udid);
  const runtime = runtimeHeld(runtimes, id, name, spec.runtime);
  if (!m.asUser) return { udid: (await m.simctl(["clone", udid, name, m.set], 180_000)).trim(), name, runtime, note: null };
  // A lease user cannot read this agent's default set, so nothing is cloned across: a fresh device of the source's type and runtime (AFK-1005).
  if (!type || !id) throw new Error(`${name}'s device type or runtime is unknown, so no device like it can be made`);
  const made = (await m.sim(["--set", m.set, "create", name, type, id], 180_000)).trim();
  return { udid: made, name, runtime, note: `${name} was made fresh, not cloned: this Mac's leases run as lease users, so none of ${name}'s data, apps or settings came across` };
}

/**
 * A lease's device (AFK-15312): the one kept from before, one like `from`, or
 * a fresh one of a type, and the iOS it is on. A kept device or a `from` on
 * another iOS than the one named is refused before anything is made.
 */
export async function leaseDevice(spec: LeaseSpec, m: DeviceMaker): Promise<LeasedDevice> {
  const runtimes = (JSON.parse(await m.simctl(["list", "runtimes", "-j"])) as { runtimes?: SimRuntime[] }).runtimes ?? [];
  if (spec.resume) return keptLeaseDevice(spec, m, runtimes);
  if (spec.from) return deviceLike(spec.from, spec, m, runtimes);
  if (!spec.deviceType) throw new Error("a lease names a device to clone or a device type");
  const runtime = runtimeFor(runtimes, spec.deviceType, spec.runtime, m.own);
  const udid = (await m.sim(["--set", m.set, "create", spec.deviceType, spec.deviceType, runtime.identifier], 180_000)).trim();
  return { udid, name: spec.deviceType, runtime: inWords(runtime), note: null };
}

/** A lease user, as the helper made it: the helper declares it (AFK-2014). */
export type { LeaseUser };

/** A lease user as this agent holds it: whose session it is (null while it waits in the pool), and what its anchor lets through. */
interface LeaseUserHeld extends LeaseUser {
  sessionId: string | null;
  usedAt: number;
  printers: string[];
  ports: number[];
  /** Its own loopback listeners the Mac may reach: its leases' Appiums (AFK-1762). */
  listens?: number[];
  /** Its reset failed, so something of an earlier run may still run as it: never leased until one passes (AFK-2298). */
  unreset?: boolean;
  /** A build user's repo (`<slug>/<name>`), whose builds and tests it runs (AFK-2409); absent on a lease user. */
  repo?: string;
  /** The last commit handed to each of its slots, which the next hand-over's bundle there starts from. */
  handed?: Record<string, string>;
}

/**
 * A request the helper was sent and never answered (AFK-2336): it may still
 * run it, since its queue runs one at a time and goes on after this agent
 * stops waiting. Unlike a refusal it answered, nothing says it did nothing.
 */
export class HelperUnanswered extends Error {}

/** One request to the root helper, one JSON line each way. */
export function askHelper(req: HelperRequest, socket = HELPER_SOCKET): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const conn = connect(socket);
    let buf = "";
    let sent = false;
    conn.setEncoding("utf8");
    conn.setTimeout(180_000, () => conn.destroy(new HelperUnanswered(`the helper did not answer ${String(req.verb)}`)));
    conn.on("connect", () => {
      conn.write(`${JSON.stringify(req)}\n`);
      sent = true;
    });
    conn.on("data", (d: string) => (buf += d));
    conn.on("error", (e: Error) => reject(sent && !(e instanceof HelperUnanswered) ? new HelperUnanswered(`the helper went before answering ${String(req.verb)}: ${e.message}`) : e));
    conn.on("close", () => {
      try {
        const said = JSON.parse(buf) as { ok?: unknown; error?: string };
        if (said.error) reject(new Error(`the helper: ${said.error}`));
        else resolve(said.ok);
      } catch {
        reject(new HelperUnanswered(`the helper gave no answer to ${String(req.verb)}`));
      }
    });
  });
}

/**
 * The lease users this agent holds (AFK-1005), kept in `mac/lease-users.json`
 * so a restart knows whose each is. The helper's ledger is the truth: a user
 * it no longer has is forgotten here, and one it has that nobody here holds
 * is deleted.
 */
export class LeaseUsers {
  users = new Map<string, LeaseUserHeld>();
  private refilling: Promise<void> | null = null;
  private taking: Promise<unknown> = Promise.resolve();

  readonly file: string;
  readonly helper: (req: HelperRequest) => Promise<unknown>;
  readonly warm: (u: LeaseUser) => Promise<void>;
  readonly resolve: (host: string) => Promise<string[]>;
  readonly poolSize: number;

  constructor(
    file: string,
    helper: (req: HelperRequest) => Promise<unknown> = askHelper,
    warm: (u: LeaseUser) => Promise<void> = async (u) => {
      // A new user's first simctl takes 15 to 19 s (AFK-995): taken here, before a session waits on it.
      await simctlAs(u.name, ["--set", path.join(u.home, "sims"), "list", "devices", "-j"], 120_000);
    },
    resolve: (host: string) => Promise<string[]> = async (host) => (isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address)),
    poolSize = LEASE_POOL,
  ) {
    this.file = file;
    this.helper = helper;
    this.warm = warm;
    this.resolve = resolve;
    this.poolSize = poolSize;
    if (existsSync(file)) {
      for (const u of JSON.parse(readFileSync(file, "utf8")) as LeaseUserHeld[]) this.users.set(u.name, u);
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify([...this.users.values()], null, 2), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /**
   * At the helper's first word since this agent started: agree with it, and
   * stop whatever an earlier run left running as each user. No job here holds
   * a user yet, since none runs before the helper answers, and the reset has
   * stopped the users' own listeners: so no port a crashed job saved is
   * passed again, where a later job's listener might be on it (AFK-2550).
   */
  async reconcile(): Promise<void> {
    const theirs = (await this.helper({ verb: "list" })) as LeaseUser[];
    const known = new Set(theirs.map((u) => u.name));
    for (const name of [...this.users.keys()]) if (!known.has(name)) this.users.delete(name);
    for (const u of theirs) {
      const held = this.users.get(u.name);
      if (!held) {
        log(`lease user ${u.name} is nobody's here; deleting it`);
        await this.helper({ verb: "delete", name: u.name }).catch((e: Error) => log(e.message));
        continue;
      }
      held.ports = [];
      held.listens = [];
      await this.reset(held).catch((e: Error) => log(e.message));
      await this.allow(held).catch((e: Error) => log(e.message));
    }
    this.save();
    this.refill();
  }

  /** Stops whatever runs as the user, marking it unleasable where the helper could not. */
  private async reset(u: LeaseUserHeld): Promise<void> {
    try {
      await this.helper({ verb: "reset", name: u.name });
      delete u.unreset;
    } catch (e) {
      u.unreset = true;
      throw e;
    }
  }

  /** The session's lease user: the one it has, else one from the pool, else one made now. */
  async forSession(sessionId: string): Promise<LeaseUser> {
    // One at a time, so two leases of one session never take two users.
    const u = await this.chained(async () => {
      const had = [...this.users.values()].find((u) => u.sessionId === sessionId);
      if (had) {
        if (had.unreset) await this.reset(had).finally(() => this.save());
        return had;
      }
      let u = this.pooled();
      if (!u) u = await this.make();
      u.sessionId = sessionId;
      u.usedAt = Date.now();
      this.save();
      return u;
    });
    this.refill();
    return u;
  }

  /** A fresh user waiting in the pool: nobody's session, no repo's builds, reset. */
  private pooled(): LeaseUserHeld | undefined {
    return [...this.users.values()].find((x) => x.sessionId === null && !x.repo && !x.unreset);
  }

  /**
   * The repo's build user (AFK-2409): the one it has, else one from the pool,
   * else one made now. One repo is one product and one client, so its builds
   * share the user and its warm checkout and DerivedData; no other repo's
   * build ever runs as it. Its anchor is a build's: off the Mac, not to it.
   * `claim` is told the user on the taking chain, before anything awaits, so
   * a `dropRepo` queued behind this take finds it held (AFK-2551).
   */
  async forRepo(repo: string, claim: (u: LeaseUserHeld) => void = () => {}): Promise<LeaseUserHeld> {
    const u = await this.chained(async () => {
      const had = this.ofRepo(repo);
      if (had) {
        claim(had);
        if (had.unreset) await this.reset(had).finally(() => this.save());
        had.usedAt = Date.now();
        this.save();
        return had;
      }
      let u = this.pooled();
      if (!u) u = await this.make();
      u.repo = repo;
      claim(u);
      u.usedAt = Date.now();
      u.ports = [];
      this.save();
      await this.allow(u);
      return u;
    });
    this.refill();
    return u;
  }

  ofRepo(repo: string): LeaseUserHeld | null {
    return [...this.users.values()].find((u) => u.repo === repo) ?? null;
  }

  /** The build users it holds, by repo, with when each last built. */
  builds(): { repo: string; name: string; usedAt: number }[] {
    return [...this.users.values()].filter((u) => u.repo).map((u) => ({ repo: u.repo!, name: u.name, usedAt: u.usedAt }));
  }

  /** The commit last handed to a build user's slot, which the next hand-over there starts from. */
  handed(repo: string, slotDir: string, sha: string): void {
    const u = this.ofRepo(repo);
    if (!u) return;
    u.handed = { ...u.handed, [slotDir]: sha };
    u.usedAt = Date.now();
    this.save();
  }

  /** A job's forward listeners on this agent's loopback, which its build user may reach while it runs, or no longer (AFK-2409). */
  async buildPorts(repo: string, ports: number[], open: boolean): Promise<void> {
    const u = this.ofRepo(repo);
    if (!u || ports.length === 0) return;
    u.ports = open ? [...new Set([...u.ports, ...ports])] : u.ports.filter((p) => !ports.includes(p));
    this.save();
    await this.allow(u);
  }

  /** What a build user's home holds, as the helper measures it: this agent can't read inside it. */
  async size(repo: string): Promise<number> {
    const u = this.ofRepo(repo);
    if (!u) return 0;
    const said = (await this.helper({ verb: "size", name: u.name })) as { bytes?: unknown };
    return typeof said?.bytes === "number" ? said.bytes : 0;
  }

  /** Runs `f` on the taking chain, after every take and claim before it. */
  private chained<T>(f: () => Promise<T>): Promise<T> {
    const run = this.taking.then(f);
    this.taking = run.catch(() => {});
    return run;
  }

  private async make(): Promise<LeaseUserHeld> {
    const made = (await this.helper({ verb: "create" })) as LeaseUser;
    const u: LeaseUserHeld = { name: made.name, uid: made.uid, home: made.home, staging: made.staging, sessionId: null, usedAt: Date.now(), printers: [], ports: [] };
    this.users.set(u.name, u);
    this.save();
    await this.allow(u);
    await this.warm(u).catch((e: Error) => log(`warming ${u.name}: ${e.message}`));
    log(`made lease user ${u.name}`);
    return u;
  }

  /** Make fresh users until the pool holds `poolSize`, one at a time, in the background. */
  refill(): void {
    if (this.refilling) return;
    this.refilling = (async () => {
      while ([...this.users.values()].filter((u) => u.sessionId === null && !u.repo && !u.unreset).length < this.poolSize) await this.make();
    })()
      .catch((e: Error) => log(`the lease user pool: ${e.message}`))
      .finally(() => (this.refilling = null));
  }

  /** The sessions it holds users for, with when each was last used: what the hello asks afk about. */
  sessions(): { sessionId: string; usedAt: number }[] {
    return [...this.users.values()].filter((u) => u.sessionId).map((u) => ({ sessionId: u.sessionId!, usedAt: u.usedAt }));
  }

  touch(sessionId: string | undefined): void {
    const u = [...this.users.values()].find((x) => x.sessionId === sessionId);
    if (!u) return;
    u.usedAt = Date.now();
    this.save();
  }

  /** The lease user whose set this is, or null where it is this agent's own. */
  ownerOfSet(set: string): LeaseUserHeld | null {
    return [...this.users.values()].find((u) => set === path.join(u.home, "sims")) ?? null;
  }

  ofSession(sessionId: string | undefined): LeaseUserHeld | null {
    return [...this.users.values()].find((u) => u.sessionId === sessionId) ?? null;
  }

  /**
   * The session can never come back, or holds nothing here: its user goes,
   * with every device and file it had. `idle` is asked on the taking chain,
   * and where it holds the user is taken out of `users` and the file there,
   * so no lease is handed a user whose delete is under way (AFK-2336). The
   * delete runs off the chain, since it can take minutes. Only a refusal the
   * helper answered gives the user back, and only while its session has
   * taken no other; otherwise it stays apart, and a restart's reconcile
   * deletes it as nobody's.
   */
  async drop(sessionId: string, idle: (u: LeaseUserHeld) => Promise<boolean> = async () => true): Promise<void> {
    await this.dropOne(() => this.ofSession(sessionId), `session ${sessionId}'s`, idle);
  }

  /** The repo's build user goes, with its checkouts and DerivedData, once its builds have left it idle (AFK-2409): as `drop`. */
  async dropRepo(repo: string, idle: (u: LeaseUserHeld) => Promise<boolean> = async () => true): Promise<boolean> {
    return this.dropOne(() => this.ofRepo(repo), `${repo}'s builds'`, idle);
  }

  /** Whether it went: false where nobody holds it, or it was not idle. */
  private async dropOne(find: () => LeaseUserHeld | null, whose: string, idle: (u: LeaseUserHeld) => Promise<boolean>): Promise<boolean> {
    const u = await this.chained(async () => {
      const u = find();
      if (!u || !(await idle(u))) return null;
      this.users.delete(u.name);
      this.save();
      return u;
    });
    if (!u) return false;
    try {
      await this.helper({ verb: "delete", name: u.name });
    } catch (e) {
      if (e instanceof HelperUnanswered) throw e;
      await this.chained(async () => {
        if (find()) return;
        this.users.set(u.name, u);
        this.save();
      });
      throw e;
    }
    log(`deleted lease user ${u.name}, ${whose}`);
    return true;
  }

  /** What the session's printer leases let its user reach (`fence`), each resolved to its addresses. */
  async fence(sessionId: string, printers: { host: string; port: number }[]): Promise<number> {
    const u = this.ofSession(sessionId);
    if (!u) return 0;
    const addresses = new Set<string>();
    // Every printer the session leases: its leases bound them, each printer the lease of one session at a time (AFK-8995).
    for (const p of printers) for (const a of await this.resolve(p.host).catch(() => [])) addresses.add(a);
    const had = u.printers;
    u.printers = [...addresses];
    try {
      await this.allow(u);
    } catch (e) {
      // The helper refused the whole list (its own bound on hosts among the ways): the user keeps what it reached,
      // and afk hears why, to tell the session (AFK-8995).
      u.printers = had;
      throw e;
    }
    this.save();
    return u.printers.length;
  }

  /** A listener of this agent's on loopback the session's user may reach (`reach`), or no longer. */
  async port(sessionId: string | undefined, port: number, open: boolean): Promise<void> {
    const u = this.ofSession(sessionId);
    if (!u) return;
    u.ports = open ? [...new Set([...u.ports, port])] : u.ports.filter((p) => p !== port);
    this.save();
    await this.allow(u);
  }

  /** One of the user's own listeners on loopback this agent may reach (its lease's Appium), or no longer (AFK-1762). */
  async listen(sessionId: string | undefined, port: number, open: boolean): Promise<void> {
    const u = this.ofSession(sessionId);
    if (!u) return;
    const had = u.listens ?? [];
    u.listens = open ? [...new Set([...had, port])] : had.filter((p) => p !== port);
    this.save();
    await this.allow(u);
  }

  /**
   * The ports a lease's Appium opens in its user's anchor while it runs, or closes at its stop (AFK-1762):
   * the agent reaches Appium, and Appium its WebDriverAgent and that agent's MJPEG stream. WebDriverAgent and
   * its stream are the user's own listeners too, so they pass in as Appium's port does: on lo0 their answers
   * leave as the user's, and the state of Appium's outbound connection doesn't carry them past the drop
   * (AFK-1821).
   */
  async appium(sessionId: string | undefined, p: { port: number; wda: number; mjpeg: number }, open: boolean): Promise<void> {
    for (const q of [p.port, p.wda, p.mjpeg]) await this.listen(sessionId, q, open);
    for (const q of [p.wda, p.mjpeg]) await this.port(sessionId, q, open);
  }

  /** Every user's allow sent again (AFK-2550): a helper that started again loaded every anchor empty, so its build users reach nothing and its leases lose their ports. */
  async refence(): Promise<void> {
    for (const u of [...this.users.values()]) await this.allow(u).catch((e: Error) => log(`fencing ${u.name} again: ${e.message}`));
  }

  private allow(u: LeaseUserHeld): Promise<unknown> {
    // A build user's is open (AFK-2409): anywhere off the Mac but its private ranges, and on loopback only its jobs' forwards.
    if (u.repo) return this.helper({ verb: "allow", name: u.name, hosts: [], loopbackPorts: u.ports, listenPorts: [], open: true });
    return this.helper({ verb: "allow", name: u.name, hosts: [...leaseAllow(), ...u.printers], loopbackPorts: u.ports, listenPorts: u.listens ?? [] });
  }
}

interface Config {
  coordinator: string;
  token: string;
  /** The hub door's certificate and key (AFK-1931), where it was joined to a hub; absent on a Mac board. */
  door?: DoorFiles | null;
}

/**
 * A dispatcher for node's own fetch and WebSocket that presents the Mac's
 * certificate (AFK-1931). node bundles undici but exports none of it, so its
 * Agent is borrowed from the global dispatcher, which a first fetch makes.
 */
async function certDispatcher(door: DoorFiles): Promise<object> {
  await fetch("data:,").catch(() => {});
  const global = (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")] as { constructor: new (o: object) => object } | undefined;
  if (!global) throw new Error("this node holds no dispatcher to present a client certificate with");
  const pem = readFileSync(door.pem, "utf8");
  return new global.constructor({ connect: { cert: pem, key: pem } });
}

async function readConfig(): Promise<Config> {
  const coordinator = (process.env.AFK_COORDINATOR_URL ?? "").replace(/\/+$/, "");
  if (!coordinator) throw new Error("AFK_COORDINATOR_URL is not set");
  // A scratch agent (a rehearsal tier's) may read its token from a mode-600
  // file instead; a joined Mac's is always the Keychain's.
  const file = process.env.AFK_MAC_TOKEN_FILE;
  const service = process.env.AFK_MAC_KEYCHAIN_SERVICE ?? "afk-mac-agent";
  const token = file
    ? readFileSync(file, "utf8").trim()
    : (await run("/usr/bin/security", ["find-generic-password", "-s", service, "-a", coordinator, "-w"])).trim();
  if (!token) throw new Error(`no token in the Keychain for ${coordinator}`);
  const door = doorFiles(process.env.AFK_MAC_DOOR_DIR ?? path.join(AFK_HOME, "mac-agent", "door"));
  return { coordinator, token, door: existsSync(door.pem) ? door : null };
}

export class Agent {
  readonly cfg: Config;
  readonly version: string;
  readonly self: string;
  local = false;
  /**
   * A Do's environment's agent in its throwaway VM (AFK-9550, `ENV_AGENT_SCRIPT`): the VM's account is
   * its own and goes with the job, so it builds and leases as itself, as a board's own Mac does. Read at
   * the first hello; the hub lets it through only by its own record of the join, never by this.
   */
  guest: boolean | null = null;
  macId: string | null = null;
  slots = { builds: 1, sims: 1 };
  /** The hello's last line on its slots, logged again only once it changes. */
  private slotsSaid = "";
  /** The Mac's processes with their footprints, and its memory in use: fields, so the suite can stand them in (AFK-9846). */
  procs: () => Promise<ProcRow[]> = () => procRows();
  vmStat: () => Promise<string> = () => run("/usr/bin/vm_stat", []);
  xcodes: Xcode[] = [];
  /** What is running: a build, a test or a lease, by job id. */
  jobs = new Map<string, Held>();
  /** Recordings by afk's id, held here until afk has their files (AFK-928). */
  takes = new Map<string, Take>();
  /** The tasks it holds, by id, until it has reported them (AFK-1794): each poll lists them. */
  tasks = new Set<string>();
  recordingsDir = path.join(WORK, "recordings");
  /** Where builds, results, logs and slots are: `$AFK_HOME/mac`. */
  work = WORK;
  /** Its own memory readings (AFK-9846), kept across its restarts in its work directory: a field, so the suite can point it elsewhere. */
  peaksFile = path.join(this.work, "memory-peaks.json");
  /** On a Mac with the root helper, the lease users its simulators run as (AFK-1005); null where they run as this agent. */
  leaseUsers: LeaseUsers | null = null;
  /** On a VM host, its golden images, or why its VMs can't be used (AFK-1682); null where builds don't run in VMs. */
  vm: { images: VmImage[]; problem: string | null } | null = null;
  /** Each running VM's address and forward listeners, by job, as the helper's VM anchor holds them. */
  vmFences = new Map<string, VmFence>();
  /** Where setup declares the helper, and where it listens: fields, so the suite can point them elsewhere. */
  helperPlist = HELPER_PLIST;
  helperSocket = HELPER_SOCKET;
  /** The host's upkeep's files (AFK-2892), a field so the suite can point them elsewhere. */
  upkeepFiles = { drain: UPKEEP_DRAIN, result: UPKEEP_RESULT, idle: UPKEEP_IDLE };
  /** On a Mac that declares the root helper, what it and lease-run last said (AFK-2550); empty where it declares none. */
  siblings: Partial<Record<"helper" | "leaseRun", SiblingSeen>> = {};
  /** When the helper last said it started: a later start has loaded every anchor empty (AFK-2550). */
  private helperStartedAt: string | null = null;
  private refreshing: Promise<void> | null = null;
  /** The `unready` the hub last heard, so a change is told at once rather than at the next hello. */
  private toldUnready = "";
  /** What it learnt of WebDriverAgent on this boot (AFK-5012), kept in its work directory. */
  private wda: WdaWatch | null = null;
  /** This boot, by `kern.boottime`: read at the first hello. A field, so the suite can name one. */
  boot: string | null = null;
  /** When a lease's Appium last said WebDriverAgent failed to launch, and when a probe last ran. */
  wdaFailedAt = 0;
  private wdaTriedAt = 0;
  private wdaProbing: Promise<void> | null = null;
  /** The device a probe makes: an iPhone on the iOS a lease gets by default (`wdaProbeDevice`). */
  probeDevice: { type: string; runtime: string } | null = null;
  /** One probe of WebDriverAgent: null where it started, else why not; a throw where nothing could be learnt. A field, so the suite can stand one in. */
  probeWda: () => Promise<string | null> = () => this.wdaProbeOnce();
  /** Each build slot's hold to its size running after its last build (AFK-2551): the next build in it waits for it to settle. */
  slotHolds = new Map<string, Promise<void>>();
  readonly roles = rolesFrom(process.env.AFK_MAC_ROLES);
  private sweeping: ReturnType<typeof setInterval> | null = null;
  /** What presents the door's certificate (AFK-1931), or null on a Mac board. */
  dispatcher: object | null = null;
  private lastHello = 0;
  private stopping = false;

  constructor(cfg: Config, self: string) {
    this.cfg = cfg;
    this.self = self;
    this.version = createHash("sha256").update(readFileSync(self, "utf8")).digest("hex").slice(0, 12);
  }

  async api(route: string, body: unknown, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.cfg.coordinator}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      ...this.through(),
    } as RequestInit);
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = `${route}: ${res.status} ${String(json.error ?? "")}`;
      // Only afk refusing it is final (AFK-6104): a 5xx, the door's 503 among them, a 408 or a 429 is a failure on the way.
      throw res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429 ? new Refused(message) : new Error(message);
    }
    return json;
  }

  /** Every report of a finished task or job waits on this hold while afk fails to take them (AFK-6104). */
  readonly reportHold = new ReportHold((e) => e instanceof Refused, REPORT_BACKOFF_MS, REPORT_GIVE_UP_MS, (line) => log(line));

  /**
   * Report a lease up until afk answers (AFK-681). A report that timed out
   * may have landed, so it means unknown, not failed: it is sent again, which
   * afk takes as a repeat. Only afk refusing it, or the lease being stopped
   * meanwhile, gives up. Whether afk still holds the lease.
   */
  async reportLeased(jobId: string, result: Record<string, unknown>): Promise<boolean> {
    let said: Record<string, unknown> = {};
    await this.reportHold.send(
      `lease ${jobId}'s report`,
      async () => (said = await this.report(jobId, { state: "leased", result })),
      () => !this.jobs.has(jobId) || this.stopping,
    );
    return typeof said.state !== "string" || said.state === "leased";
  }

  /**
   * A build's or test's last report, sent until afk answers it (AFK-6104),
   * with the job still held so a hello between tries doesn't end it as lost.
   * Where afk refuses a done report, one short failure naming the refusal
   * goes in its place.
   */
  async reportEnded(jobId: string, r: Record<string, unknown>): Promise<void> {
    try {
      await this.reportHold.send(`${String(r.state)} report of ${jobId}`, () => this.report(jobId, r));
    } catch (e) {
      log(`job ${jobId}: afk did not take its ${String(r.state)} report:`, (e as Error).message);
      if (r.state === "done" && e instanceof Refused) {
        await this.reportHold.send(`failed report of ${jobId}`, () => this.report(jobId, { state: "failed", error: `afk refused this job's result: ${(e as Error).message}` })).catch((e: Error) => log(`job ${jobId}: afk refused its failure too:`, e.message));
      }
    }
  }

  /**
   * Run a task and answer it (AFK-6104): sent until afk answers, the task
   * held meanwhile. An answer that fails on the way is never the task's own
   * error; where afk refuses a result, one short failure naming the refusal
   * goes in its place.
   */
  async answerTask(c: Extract<MacCommand, { type: "task" }>): Promise<void> {
    let answer: Record<string, unknown>;
    try {
      answer = { taskId: c.taskId, ok: true, result: await this.task(c.action, c.args) };
    } catch (e) {
      log("task failed:", (e as Error).message);
      answer = { taskId: c.taskId, ok: false, error: (e as Error).message };
    }
    const what = `${c.action} ${c.taskId}'s answer`;
    try {
      await this.reportHold.send(what, () => this.api("/api/macs/agent/report", answer));
    } catch (e) {
      log(`${what} was not taken:`, (e as Error).message);
      if (answer.ok && e instanceof Refused) {
        await this.reportHold.send(what, () => this.api("/api/macs/agent/report", { taskId: c.taskId, ok: false, error: `afk refused this ${c.action}'s result: ${(e as Error).message}` })).catch((e: Error) => log(`afk refused ${c.action} ${c.taskId}'s failure too:`, e.message));
      }
    }
  }

  async inventory(): Promise<MacHello> {
    const memoryGb = Math.round(totalmem() / 2 ** 30);
    await this.offerSlots(totalmem() / 2 ** 20);
    const name = (await run("/usr/sbin/scutil", ["--get", "ComputerName"]).catch(() => hostname())).trim();
    let model: string | null = null;
    try {
      const hw = JSON.parse(await run("/usr/sbin/system_profiler", ["SPHardwareDataType", "-json"])).SPHardwareDataType?.[0];
      model = [hw?.chip_type?.replace(/^Apple /, ""), hw?.physical_memory].filter(Boolean).join(" · ") || null;
    } catch {
      // Unknown is fine.
    }
    // What its helpers can do now (AFK-2550), lease-run's included.
    await this.refreshHelpers(true).catch((e: Error) => log("asking the helpers:", e.message));
    // Which boot this is, so what it learnt of WebDriverAgent holds for this boot alone (AFK-5012).
    this.boot ??= bootOf(await run("/usr/sbin/sysctl", ["kern.boottime"]).catch(() => ""));
    // Apple's licence holds a Mac to two macOS VMs at once (AFK-1682), and an image pulled since the last hello is offered.
    if (this.vm) {
      this.slots.builds = Math.min(this.slots.builds, VM_SLOTS);
      await this.refreshVms();
    }
    // A role that can't run offers nothing, and says why, so placement sends it nothing (AFK-2550).
    const unready = this.unready();
    this.toldUnready = JSON.stringify(unready);
    // Put in place whole, so a job that starts meanwhile never reads its default from half a list (AFK-15312).
    this.xcodes = await installedXcodes();
    let runtimes: { platform: string; version: string }[] = [];
    let deviceTypes: string[] = [];
    let devices: { udid: string; name: string; state: string }[] = [];
    try {
      const r = JSON.parse(await simctl(["list", "runtimes", "-j"])) as { runtimes?: SimRuntime[] };
      runtimes = (r.runtimes ?? []).filter((x) => x.isAvailable).map((x) => ({ platform: x.platform ?? "iOS", version: x.version }));
      const t = JSON.parse(await simctl(["list", "devicetypes", "-j"])) as { devicetypes?: { name: string; productFamily?: string }[] };
      deviceTypes = (t.devicetypes ?? []).filter((x) => /iPhone|iPad/.test(x.productFamily ?? x.name)).map((x) => x.name);
      this.probeDevice = wdaProbeDevice(r.runtimes ?? [], deviceTypes, this.ownXcode());
      devices = parseDevices(await simctl(["list", "devices", "-j"]))
        .filter((d) => d.isAvailable !== false)
        .map((d) => ({ udid: d.udid, name: d.name, state: d.state }));
    } catch (e) {
      log("could not list simulators:", (e as Error).message);
    }
    const network = await discoverNetwork();
    let host = hostname();
    try {
      const ts = JSON.parse(await run("/Applications/Tailscale.app/Contents/MacOS/Tailscale", ["status", "--json"], { timeout: 5_000 }));
      if (ts?.Self?.DNSName) host = String(ts.Self.DNSName).replace(/\.$/, "");
    } catch {
      // No tailnet: the hostname will do on a LAN.
    }
    return {
      version: this.version,
      name,
      model,
      memoryGb,
      host,
      ...offered(this.slots, this.xcodes, this.vm?.images ?? null, unready),
      runtimes,
      deviceTypes,
      devices,
      network,
      roles: [...this.roles],
      leaseUsers: !!this.leaseUsers && !this.local,
      unready,
      // A probe's user is held for no session of afk's (AFK-5012), so afk is never asked about it.
      leaseSessions: (this.leaseUsers?.sessions() ?? []).filter((x) => x.sessionId !== WDA_PROBE_SESSION),
      running: [...this.jobs.keys()],
      kept: this.keptJobs(),
    };
  }

  /**
   * The slots a hello offers (AFK-9846): the setting where a Mac's setup
   * wrote one, else `slotsFor` from this Mac's readings, an idle one taken
   * first where no job runs. The `slots:` line is logged when it changes.
   */
  async offerSlots(memoryMib: number): Promise<void> {
    if (this.jobs.size === 0) {
      const idle = vmStatInUse(await this.vmStat().catch(() => ""));
      if (idle !== null) this.recordPeak("idle", Math.round(idle / 1024));
    }
    const derived = slotsFor(memoryMib, this.peaks());
    const set = { builds: Number(process.env.AFK_MAC_BUILD_SLOTS) || 0, sims: Number(process.env.AFK_MAC_SIM_SLOTS) || 0 };
    this.slots = { builds: set.builds || derived.builds, sims: set.sims || derived.sims };
    const said = `slots: ${derived.said}${set.builds ? `; builds set to ${set.builds} by AFK_MAC_BUILD_SLOTS` : ""}${set.sims ? `; simulators set to ${set.sims} by AFK_MAC_SIM_SLOTS` : ""}`;
    if (said !== this.slotsSaid) log(said);
    this.slotsSaid = said;
  }

  /**
   * A lease's memory (AFK-9846): as a lease user, every process of that
   * user, since its companion, Appium and lease-run run outside the device's
   * launchd_sim; as this agent, the processes `pids` names and their trees.
   */
  leaseMemory(user: { uid: number } | null, pids: () => (number | null | undefined)[]): MemoryWatch {
    return new MemoryWatch(async () => {
      const rows = await this.procs();
      if (user) return uidMemory(rows, user.uid);
      return treeMemory(rows, pids().filter((p): p is number => typeof p === "number"));
    });
  }

  /**
   * A lease given back, told to afk with its high-water, which the Mac keeps
   * as a reading. Sent until afk answers, as a build's last report is
   * (AFK-6104), but never past the agent quitting, whose other jobs and
   * signing identities wait on this.
   */
  async released(jobId: string, peak: number | null): Promise<void> {
    if (peak !== null) {
      log(`lease ${jobId}: a memory high-water of ${peak} MiB`);
      this.recordPeak("sim", peak);
    }
    const r = { state: "released", ...(peak !== null ? { result: { memoryPeakMib: peak } } : {}) };
    await this.reportHold.send(`release of lease ${jobId}`, () => this.report(jobId, r), () => this.stopping).catch((e: Error) => log(`lease ${jobId}: afk did not take its release:`, e.message));
  }

  /** This Mac's own memory readings (AFK-9846). */
  peaks(): MemoryPeaks {
    return readPeaks(existsSync(this.peaksFile) ? readFileSync(this.peaksFile, "utf8") : null);
  }

  /** One more reading kept, in MiB. */
  recordPeak(kind: keyof MemoryPeaks, mib: number): void {
    try {
      mkdirSync(path.dirname(this.peaksFile), { recursive: true });
      writeFileSync(`${this.peaksFile}.next`, JSON.stringify(withPeak(this.peaks(), kind, mib)));
      renameSync(`${this.peaksFile}.next`, this.peaksFile);
    } catch (e) {
      log("keeping a memory reading:", (e as Error).message);
    }
  }

  /** The builds and tests this Mac holds files for, and is not running (AFK-872). */
  keptJobs(): string[] {
    const ids = new Set<string>();
    // A journey run's report and composed recording (AFK-1858, AFK-3651) go as its result bundle does.
    for (const [dir, suffix] of [["builds", ""], ["results", ".xcresult"], ["results", ".report"], ["results", ".composed"]] as const) {
      const at = path.join(this.work, dir);
      if (!existsSync(at)) continue;
      for (const name of readdirSync(at)) if (name.endsWith(suffix)) ids.add(name.slice(0, name.length - suffix.length));
    }
    return [...ids].filter((id) => isJobId(id) && !this.jobs.has(id));
  }

  /**
   * Remove a build's or test's files once afk says no session can name them
   * (AFK-872): its app, its result bundle and its log. afk names only jobs
   * it has a row for on this Mac, so another board's agent sharing this
   * folder never has them taken; what no board names goes by age.
   */
  dropUnnamed(ids: unknown): void {
    for (const id of Array.isArray(ids) ? ids : []) {
      if (!isJobId(id) || this.jobs.has(id)) continue;
      for (const at of [path.join(this.work, "builds", id), ...[".xcresult", ".report", ".composed"].map((x) => path.join(this.work, "results", `${id}${x}`)), path.join(this.work, "logs", `${id}.log`)]) {
        rmSync(at, { recursive: true, force: true });
      }
      log(`job ${id}: no session can name it any more; its files are removed`);
    }
  }

  /** The door's certificate on a request or websocket, where this Mac holds one (AFK-1931). */
  through(): { dispatcher?: object } {
    return this.dispatcher ? { dispatcher: this.dispatcher } : {};
  }

  /** Load the door's certificate, where it holds one, and renew it once due (AFK-1931). */
  async holdDoor(now = Date.now()): Promise<void> {
    const door = this.cfg.door;
    if (!door) return;
    const cert = new X509Certificate(readFileSync(door.pem));
    const due = renewDue(cert.validFrom, cert.validTo, now);
    if (due === "lapsed") throw new Error(`its door certificate lapsed at ${new Date(cert.validTo).toISOString()}: join this Mac again with a new code from Add a Mac…`);
    if (!this.dispatcher) this.dispatcher = await certDispatcher(door);
    if (due === "ok") return;
    const macId = /CN=afk-mac:([^\n,]+)/.exec(cert.subject)?.[1]?.trim();
    if (!macId) throw new Error(`its door certificate names no Mac (${cert.subject})`);
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const res = await this.api("/api/macs/agent/certificate", { csr: certificateRequest(key, macCommonName(macId)) });
    if (typeof res.certificate !== "string") throw new Error("the hub sent no certificate");
    writeFileSync(`${door.pem}.next`, `${key.export({ type: "pkcs8", format: "pem" }).toString()}${res.certificate}`, { mode: 0o600 });
    renameSync(`${door.pem}.next`, door.pem);
    this.dispatcher = await certDispatcher(door);
    log(`renewed its door certificate, until ${String(res.notAfter ?? "")}`);
  }

  /** What the kernel says of running in a VM: `kern.hv_vmm_present`, "1" in one. */
  readVmm(): Promise<string> {
    return run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"]).catch(() => "");
  }

  async hello(): Promise<void> {
    await this.holdDoor();
    // Before the inventory, whose unready and slots read it.
    this.guest ??= vmGuest(process.env.AFK_ENV_MAC, process.env.AFK_ENV_MAC ? await this.readVmm() : "");
    const said = (await this.api("/api/macs/agent/hello", await this.inventory())) as Partial<MacHelloAnswer>;
    this.macId = String(said.macId);
    this.lastHello = Date.now();
    // The coordinator saw this hello come over loopback: afk runs on this Mac.
    this.local = new URL(this.cfg.coordinator).hostname === "127.0.0.1" || new URL(this.cfg.coordinator).hostname === "localhost";
    log(`joined as ${this.macId}: ${this.slots.builds} build and ${this.slots.sims} simulator slots`);
    // What afk ended without telling this agent (AFK-798) is stopped first, so
    // its companion exits and it holds no update back.
    for (const id of Array.isArray(said.ended) ? said.ended : []) {
      const held = typeof id === "string" ? this.jobs.get(id) : undefined;
      if (!held) continue;
      log(`job ${id} has ended in afk; stopping it here`);
      await held.stop().catch((e: Error) => log(`stopping ${id}:`, e.message));
      this.jobs.delete(id);
    }
    this.dropUnnamed(said.unnamed);
    // Sessions that can never come back (AFK-1005): their lease users go, with everything they touched.
    // Each in the background, since a delete can take minutes, and checked again where it is claimed (AFK-2336).
    for (const id of Array.isArray(said.gone) ? said.gone : []) {
      if (typeof id !== "string" || this.runs(id)) continue;
      void this.leaseUsers?.drop(id, async () => !this.runs(id)).catch((e: Error) => log(`deleting ${id}'s lease user:`, e.message));
    }
    if (typeof said.agentVersion === "string" && said.agentVersion !== this.version) await this.update(said.agentVersion);
  }

  /** Replace this file with the coordinator's, once nothing is running, and exit for launchd to start it. */
  async update(want: string): Promise<void> {
    // A take afk has not fetched yet lives only in this process (AFK-928).
    if (this.jobs.size > 0 || this.takes.size > 0 || this.tasks.size > 0) return;
    const res = await fetch(`${this.cfg.coordinator}/api/macs/agent-source`, { headers: { authorization: `Bearer ${this.cfg.token}` }, ...this.through() } as RequestInit);
    if (!res.ok) return;
    const source = await res.text();
    if (createHash("sha256").update(source).digest("hex").slice(0, 12) !== want) return;
    writeFileSync(`${this.self}.next`, source);
    renameSync(`${this.self}.next`, this.self);
    log(`updated to ${want}; exiting for launchd to start it`);
    process.exit(0);
  }

  async loop(): Promise<void> {
    for (;;) {
      if (this.stopping) return;
      try {
        await this.recheck().catch((e: Error) => log("asking the helpers:", e.message));
        if (!this.macId || Date.now() - this.lastHello > REHELLO_MS) await this.hello();
        // In the background: a probe takes a minute or two, and says hello when it changes what the hub was told (AFK-5012).
        if (this.macId) void this.checkWda();
        // The tasks it holds (AFK-1794): one it was handed and doesn't hold, afk fails as lost.
        const body: MacPoll = { tasks: [...this.tasks] };
        const { commands } = (await this.api("/api/macs/agent/poll", body, 40_000)) as { commands?: MacCommand[] };
        for (const c of commands ?? []) void this.handle(c);
        // A poll that brought work is followed at once: a tunnel (AFK-681)
        // is opened per idb connection, and waits for the next poll.
        if (commands?.length) continue;
      } catch (e) {
        log("coordinator:", (e as Error).message);
        this.macId = null;
        await new Promise((r) => setTimeout(r, 5_000));
      }
      await new Promise((r) => setTimeout(r, POLL_GAP_MS));
    }
  }

  async handle(c: MacCommand): Promise<void> {
    // Held from the moment its poll answers, before anything awaits, so the next poll lists it.
    if (c.type === "task") this.tasks.add(c.taskId);
    try {
      if (c.type === "run") {
        if (this.jobs.has(c.job.id)) return;
        if (c.job.kind === "simulator") await this.lease(c.job);
        else if (c.job.kind === "agent") await this.envAgent(c.job);
        else await this.build(c.job);
      } else if (c.type === "stop") {
        const held = this.jobs.get(c.jobId);
        if (held) await held.stop();
        else await this.report(c.jobId, { state: "cancelled" }).catch(() => {});
      } else if (c.type === "task") {
        await this.answerTask(c);
      }
    } catch (e) {
      const message = (e as Error).message;
      log(`${c.type} failed:`, message);
      if (c.type === "run") await this.report(c.job.id, { state: "failed", error: message }).catch(() => {});
    } finally {
      if (c.type === "task") this.tasks.delete(c.taskId);
    }
  }

  report(jobId: string, r: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.api("/api/macs/agent/report", { jobId, ...r });
  }

  freeSlot(kind: "builds" | "sims"): number {
    const used = new Set([...this.jobs.values()].filter((j) => (j.kind === "simulator") === (kind === "sims")).map((j) => j.slot));
    for (let i = 0; ; i++) if (!used.has(i)) return i;
  }

  // ── Builds and tests ──────────────────────────────────────────────────────

  /** A build or test, in the place this Mac builds in (AFK-2551). */
  async build(job: MacRunJob): Promise<void> {
    await this.ready("vm");
    return this.runBuild(job, this.placeFor(job));
  }

  /**
   * Where a job builds: in a throwaway VM on a VM host (AFK-1682), else as
   * its repo's build user on a Mac with the root helper (AFK-2409), else, on
   * a board's own Mac or a Do's environment's VM alone, as this agent (AFK-9550). A delivery's archive is made in a VM too, unsigned, and
   * signed on the host once the VM has gone (AFK-2503).
   */
  placeFor(job: MacRunJob): BuildPlace {
    if (!this.local && !this.guest && !this.helperDeclared()) throw new Error(`this Mac can't run it: ${NO_HELPER}`);
    if (this.vm && !this.local) return new VmPlace(this);
    const users = this.local ? null : this.leaseUsers;
    if (!users && !this.local && this.helperDeclared()) throw new Error("this Mac runs the root helper, and its builds never run as this agent: the helper has not answered yet");
    return users ? new UserPlace(this, users) : new AgentPlace(this);
  }

  /**
   * One build or test, wherever it runs (AFK-2551): the log and its flush,
   * the held record, the fetch, the place's checkout, signing in the place or
   * on the host once it has gone, the job's forwards, its steps, xcodebuild
   * and what it made brought out, and the report. The place says only how
   * each command runs and how a tree comes out of it.
   */
  async runBuild(job: MacRunJob, place: BuildPlace): Promise<void> {
    const spec = job.spec as unknown as BuildSpec;
    const slot = this.freeSlot("builds");
    const logFile = path.join(WORK, "logs", `${job.id}.log`);
    mkdirSync(path.dirname(logFile), { recursive: true });
    const out = createWriteStream(logFile);
    let text = "";
    const say = (s: string) => {
      text = tail(text + s, 256_000);
      out.write(s);
    };
    let stopped = false;
    const held: Held = {
      kind: job.kind,
      slot,
      user: null,
      stop: async () => {
        stopped = true;
        place.stop();
      },
    };
    this.jobs.set(job.id, held);
    const flush = setInterval(() => void this.report(job.id, { log: tail(text) }).catch(() => {}), 5_000);
    const started = Date.now();
    const result: Record<string, unknown> = {};
    let signing: Signing | null = null;
    // A delivery's archive a place that signs after made unsigned, once it is out in this agent's own `builds/` (AFK-2503).
    let archived: string | null = null;
    let forwards: { listening: LocalForward[]; close: () => void } | null = null;
    let fenced: number[] = [];
    // Its landing's changed paths, once written in the place (AFK-3257).
    let changedFile: string | null = null;
    // The last report, sent once the job is cleaned up and before it is let go, out of reach of its catch (AFK-6104).
    let ended: Record<string, unknown>;
    // Its memory, read from the moment its place is open (AFK-9846).
    let memory: MemoryWatch | null = null;
    let memoryPeak: number | null = null;
    try {
      if (job.kind === "build" && spec.archive) {
        if (!spec.signing) throw new Error("an archive is signed: it needs signing material");
        if (!/^\d+(\.\d+){0,2}$/.test(spec.archive.buildNumber)) throw new Error(`${spec.archive.buildNumber} is not a build number`);
      }
      await place.open(job, held, { say, stopped: () => stopped });
      memory = new MemoryWatch(() => place.memoryNow()).start();
      const commit = await this.fetchCommit(spec, say);
      if (stopped) throw new Error("stopped");
      await place.checkOut(commit);
      Object.assign(result, place.said);
      const run = (argv: string[], o?: PlaceRun) => place.run(argv, o);
      if (spec.signing && !place.signsAfter) {
        // Fetched only now, for this job alone, and deleted when it ends (AFK-645): as the build user, in its own keychain (AFK-2409).
        const material = readSigningMaterial(await this.api("/api/macs/agent/signing", { jobId: job.id }));
        signing = await place.openSigning(job.id, material);
        Object.assign(place.env, signing.files);
        result.signedAs = signing.name;
      }
      // A lander check's services, on this Mac for this job alone (AFK-910), and the session's own ports, keyed by
      // this job (AFK-896). The place lets its commands reach these listeners, and no other of this agent's.
      let vars: Record<string, string> = {};
      const wanted = forwardsOf(job.id, spec);
      if (wanted.length) {
        const host = place.forwardHost();
        const opened: { listening: LocalForward[]; close: () => void }[] = [];
        forwards = { listening: [], close: () => opened.forEach((o) => o.close()) };
        for (const w of wanted) {
          const o = await this.openForwards(w, say, host);
          opened.push(o);
          forwards.listening.push(...o.listening);
        }
        vars = forwardEnv(forwards.listening, host);
        fenced = forwards.listening.map((l) => l.localPort);
        await place.fence(fenced, true);
      }
      // The paths its landing changes (AFK-3257), outside the checkout, named to its steps, its test runner and a journey's command.
      const changedText = changedPathsText(spec.changedPaths);
      if (changedText !== null) changedFile = await place.putChangedPaths(job.id, changedText);
      else if (spec.changedPaths !== undefined) say("▸ no list of the landing's changed paths: the hub sent one no file of a path a line can hold\n");
      const listed: Record<string, string> = changedFile ? { [CHANGED_PATHS_ENV]: changedFile } : {};
      const runEnv = { ...vars, ...expandEnv(spec.env, vars), ...listed };
      for (const s of spec.steps ?? []) await run(["/bin/bash", "-lc", s], { label: s, more: { ...vars, ...listed } });
      Object.assign(result, { commit: commit.sha, slot, xcode: place.xcode });
      if (job.kind === "test" && spec.journey) {
        await this.runJourney(job.id, spec, place, runEnv, fenced, result);
      } else if (job.kind === "test" && spec.swiftPackage) {
        await run(["/usr/bin/xcrun", "swift", "test", "--package-path", spec.swiftPackage], { label: "swift test", more: runEnv });
      } else {
        const base = [
          ...(spec.workspace ? ["-workspace", spec.workspace] : spec.project ? ["-project", spec.project] : []),
          "-scheme",
          spec.scheme!,
          "-configuration",
          spec.configuration ?? "Debug",
          "-derivedDataPath",
          place.derived,
          ...(spec.extraArgs ?? []),
          // The job's own keychain, for codesign; xcodebuild finds the identity on the search list.
          ...(signing ? [`OTHER_CODE_SIGN_FLAGS=--keychain ${signing.keychain}`] : []),
          // Signed on the host once the place has gone: it holds no identity to sign with.
          ...(spec.signing && place.signsAfter ? ["CODE_SIGNING_ALLOWED=NO"] : []),
        ];
        if (job.kind === "build" && spec.archive && place.signsAfter) {
          archived = await this.archiveUnsigned(job.id, spec, base, place);
        } else if (job.kind === "build" && spec.archive) {
          if (!signing) throw new Error("an archive is signed: it needs signing material");
          Object.assign(result, await this.archive(job.id, spec, base, signing, place));
        } else if (job.kind === "build") {
          const sdk = spec.sdk ?? "iphonesimulator";
          await run(["/usr/bin/xcrun", "xcodebuild", ...base, "-sdk", sdk, ...(spec.destination ? ["-destination", spec.destination] : []), "build"], { label: "xcodebuild build" });
          Object.assign(result, await this.products(job.id, spec, base, place));
        } else {
          const destination = spec.destination ?? "generic/platform=iOS Simulator";
          await run(["/usr/bin/xcrun", "xcodebuild", ...base, "-destination", destination, "build-for-testing"], { label: "xcodebuild build-for-testing" });
          // The run's environment reaches the test runner under TEST_RUNNER_, and its result bundle is kept for the
          // session to fetch (AFK-695): written in the place, and brought out after.
          const kept = resultBundle(job.id);
          const xcresult = path.join(place.scratch("results", job.id), path.basename(kept));
          await removeTree(kept);
          mkdirSync(path.dirname(kept), { recursive: true });
          if (xcresult !== kept) {
            await place.remove(xcresult);
            await run(["/bin/mkdir", "-p", path.dirname(xcresult)], { cwd: place.home });
          }
          try {
            await run(["/usr/bin/xcrun", "xcodebuild", ...base, "-destination", destination, "-resultBundlePath", xcresult, "test-without-building"], {
              label: "xcodebuild test-without-building",
              more: testRunnerEnv(runEnv),
            });
          } finally {
            if (await place.isDir(xcresult)) {
              // Read in the place, since only a Mac has xcresulttool: what passed and what failed, for a session
              // that has no Mac (AFK-695).
              const said = await run(["/usr/bin/xcrun", "xcresulttool", "get", "test-results", "summary", "--path", xcresult, "--compact"], { cwd: place.home }).catch(() => "");
              const summary = testSummary(said);
              if (summary) result.summary = summary;
              await place.bringOut(path.dirname(xcresult), path.basename(xcresult), path.dirname(kept)).then(
                () => {
                  result.xcresult = true;
                },
                (e: Error) => say(`\n✗ ${e.message}\n`),
              );
              if (xcresult !== kept) await place.remove(xcresult).catch(() => {});
            }
          }
        }
      }
      // The identity goes before the job reads done (AFK-645): done means this Mac holds none.
      if (signing) {
        await signing.done();
        signing = null;
      }
      // The place goes before anything is signed on the host: no identity is ever on this Mac while it runs.
      await place.end();
      if (archived) {
        // Fetched only now, for this job alone, and deleted when it ends (AFK-645).
        const material = readSigningMaterial(await this.api("/api/macs/agent/signing", { jobId: job.id }));
        signing = await openSigning(job.id, material, say);
        result.signedAs = signing.name;
        Object.assign(result, await this.exportOnHost(spec.archive!, archived, signing, place.xcode, { say, stopped: () => stopped }, held));
        await signing.done();
        signing = null;
      } else if (spec.signing && place.signsAfter) {
        if (typeof result.app !== "string") throw new Error("a signed build made no app to sign");
        const material = readSigningMaterial(await this.api("/api/macs/agent/signing", { jobId: job.id }));
        signing = await openSigning(job.id, material, say);
        await signOnHost(result.app, signing, say);
        result.signedAs = signing.name;
        await signing.done();
        signing = null;
      }
      result.seconds = Math.round((Date.now() - started) / 1000);
      say(`\n✓ ${job.kind} done in ${result.seconds}s${place.doneWhere}\n`);
      ended = { state: "done", log: tail(text), result };
    } catch (e) {
      const message = (e as Error).message;
      say(`\n✗ ${message}\n`);
      // A failed test's result bundle is the one most worth reading, as is a failed journey run's report (AFK-1858).
      ended = { state: stopped ? "cancelled" : "failed", log: tail(text), error: message, ...(result.xcresult || result.report || result.composed ? { result } : {}) };
    } finally {
      memoryPeak = (await memory?.finish()) ?? null;
      place.stop();
      // A VM's mount goes with the VM.
      if (changedFile && !(place instanceof VmPlace)) await place.remove(changedFile).catch(() => {});
      await place.end().catch((e: Error) => say(`\n✗ ${e.message}\n`));
      if (signing) await signing.done().catch((e: Error) => say(`\n✗ removing the signing identity: ${e.message}\n`));
      forwards?.close();
      if (fenced.length) await place.fence(fenced, false).catch((e: Error) => log(`closing ${job.id}'s forwards:`, e.message));
      clearInterval(flush);
      out.end();
      // Held to its budget before the slot is freed, so the next build in it waits for the hold (AFK-2551).
      place.release();
    }
    // What it held of this Mac's memory (AFK-9846): in a VM, the VM's size, with the guest's own use beside it.
    const peak = place.sizeMib ?? memoryPeak;
    if (peak !== null) {
      ended.result = { ...((ended.result as Record<string, unknown> | undefined) ?? {}), memoryPeakMib: peak, ...(place.sizeMib !== null && memoryPeak !== null ? { guestPeakMib: memoryPeak } : {}) };
      log(`job ${job.id}: a memory high-water of ${peak} MiB${place.sizeMib !== null ? `, the VM's size${memoryPeak !== null ? `, the guest using at most ${memoryPeak} MiB` : ""}` : ""}`);
      // Only a job that ran to its end: one that failed at its fetch read next to nothing, and would count as a reading all the same.
      if (ended.state === "done") this.recordPeak("build", peak);
    }
    try {
      await this.reportEnded(job.id, ended);
    } finally {
      this.jobs.delete(job.id);
      void pruneOld(path.join(WORK, "builds"), BUILDS_KEPT_MS, job.id);
      void pruneOld(path.join(WORK, "results"), BUILDS_KEPT_MS, job.id);
      void pruneOld(path.join(WORK, "journeys"), BUILDS_KEPT_MS, job.id);
      void pruneOld(path.join(WORK, "logs"), BUILDS_KEPT_MS, job.id);
      this.sweepTakes();
    }
  }

  // ── A Do's environment's agent (AFK-1683) ────────────────────────────────

  /**
   * A Do's own environment's Mac agent: a VM booted as a build's is, out
   * through its proxy alone, whose one way to its environment is a forward
   * on this Mac's side of its bridge to the environment's machines door,
   * which afk picks from this job. In it, `ENV_AGENT_SCRIPT` trades the join
   * code afk minted for that environment, fetches the agent the environment
   * serves (its branch's) and keeps it running, until afk stops the job and
   * the VM is deleted. Never on this Mac itself: a branch's agent is code
   * nobody has reviewed, so a Mac whose builds run on its host refuses it.
   */
  async envAgent(job: MacRunJob): Promise<void> {
    await this.ready("vm");
    const spec = job.spec as unknown as EnvAgentSpec;
    if (!this.vm || this.local) throw new Error("a branch's agent runs only in a VM, and this Mac builds on its host");
    if (!spec.code || !spec.egress) throw new Error("the hub sent no join code or egress list for this agent");
    const door = envDoorOf(spec.environment?.door);
    const macId = envJoinMac(spec.code);
    const place = new VmPlace(this);
    const slot = this.freeSlot("builds");
    const logFile = path.join(WORK, "logs", `${job.id}.log`);
    mkdirSync(path.dirname(logFile), { recursive: true });
    const out = createWriteStream(logFile);
    let text = "";
    const say = (s: string) => {
      text = tail(text + s, 256_000);
      out.write(s);
    };
    let stopped = false;
    this.jobs.set(job.id, {
      kind: job.kind,
      slot,
      user: null,
      stop: async () => {
        stopped = true;
        place.stop();
      },
    });
    const flush = setInterval(() => void this.report(job.id, { log: tail(text) }).catch(() => {}), 5_000);
    let forwards: { listening: LocalForward[]; close: () => void } | null = null;
    let error = "";
    try {
      await place.open(job, this.jobs.get(job.id)!, { say, stopped: () => stopped });
      await place.boot();
      if (stopped) throw new Error("stopped");
      const host = place.forwardHost();
      forwards = await this.openForwards({ id: job.id, services: [{ name: ENV_DOOR_SERVICE, ports: [door.port] }], port: spec.port }, say, host);
      const local = forwards.listening[0].localPort;
      await place.fence([local], true);
      say(`▸ ${spec.environment.name}'s door, ${door.host}, at ${host}:${local} through afk\n`);
      await place.run(["/bin/bash", "-c", ENV_AGENT_SCRIPT], {
        label: `the agent ${spec.environment.name} serves`,
        cwd: VM_HOME,
        more: {
          AFK_ENV_CODE: spec.code,
          AFK_ENV_MAC: macId,
          AFK_ENV_DOOR_HOST: door.host,
          AFK_ENV_DOOR_IP: host,
          AFK_ENV_DOOR_PORT: String(local),
          AFK_ENV_DOOR_CA: spec.environment.ca,
          AFK_ENV_ROLES: (spec.roles ?? []).join(","),
        },
      });
      throw new Error("the agent in the VM stopped");
    } catch (e) {
      error = (e as Error).message;
      say(`\n${stopped ? "▸ stopped" : `✗ ${error}`}\n`);
    } finally {
      // The VM goes before the job reads ended: ended means nothing of the branch's runs here.
      place.stop();
      await place.end().catch((e: Error) => say(`\n✗ ${e.message}\n`));
      forwards?.close();
      clearInterval(flush);
      out.end();
      this.jobs.delete(job.id);
      await this.report(job.id, { state: stopped ? "cancelled" : "failed", log: tail(text), ...(stopped ? {} : { error }) }).catch(() => {});
    }
  }

  // ── Builds in VMs (AFK-1682) ──────────────────────────────────────────────

  /** Report every running VM's forwards to the helper, which replaces its VM anchor with them (AFK-1682). */
  async fenceVms(): Promise<void> {
    await this.askHelper({ verb: "vmfence", jobs: [...this.vmFences.values()] });
  }

  /** A job's VM deleted, and its forwards out of the helper's anchor. */
  async endVm(jobId: string, say: (s: string) => void): Promise<void> {
    if (this.vmFences.delete(jobId)) await this.fenceVms().catch((e: Error) => log(`closing ${jobId}'s VM forwards:`, e.message));
    await askVm({ verb: "delete", job: jobId }).answer;
    say(`▸ VM deleted\n`);
  }

  // ── What the Mac's helpers can do (AFK-2550) ──────────────────────────────

  /** One request to the root helper, at the socket this agent names. */
  askHelper(req: HelperRequest): Promise<unknown> {
    return askHelper(req, this.helperSocket);
  }

  /** What lease-run says it can do, run as this agent: `hello` reads nothing, so it needs no sudo. */
  async askLeaseRun(): Promise<unknown> {
    return JSON.parse(await run(leaseRun(), ["hello"], { timeout: 30_000 }));
  }

  /** Whether setup declares that this Mac runs the root helper (AFK-2568): its LaunchDaemon, or its socket, is there. */
  helperDeclared(): boolean {
    return existsSync(this.helperPlist) || existsSync(this.helperSocket);
  }

  /** The commit the host's upkeep drains this Mac for (AFK-2892), or null. */
  upkeepDrain(): string | null {
    return upkeepDraining(readOr(this.upkeepFiles.drain));
  }

  /** What the host's last upkeep run did, or null where it can't be read. */
  upkeepResult(): unknown {
    const said = readOr(this.upkeepFiles.result);
    try {
      return said ? JSON.parse(said) : null;
    } catch {
      return null;
    }
  }

  /** The commit the host's upkeep drains this Mac for, once this agent runs nothing; null otherwise. */
  private upkeepIdleFor(): string | null {
    const drain = this.helperDeclared() ? this.upkeepDrain() : null;
    return drain && this.jobs.size === 0 && this.takes.size === 0 && this.tasks.size === 0 ? drain : null;
  }

  /** While the host's upkeep drains this Mac, say once this agent runs nothing, naming the drain's commit; otherwise say nothing. */
  tellUpkeepIdle(): void {
    const idle = this.upkeepIdleFor();
    try {
      if (idle) {
        if (readOr(this.upkeepFiles.idle) !== idle) writeFileSync(this.upkeepFiles.idle, idle);
      } else if (existsSync(this.upkeepFiles.idle)) {
        unlinkSync(this.upkeepFiles.idle);
      }
    } catch (e) {
      log("telling the host's upkeep:", (e as Error).message);
    }
  }

  /**
   * Ask the root helper again, and lease-run where `leaseRunToo` or it had a
   * problem (AFK-2550): at every hello, every poll and before each build or
   * lease, as `refreshVms` asks the runner. On a Mac that declares the
   * helper, nothing builds or leases as this agent (AFK-2568): until the
   * helper answers a hello this agent can use, its lease users aren't taken
   * up and the roles that need them can't run. At its first such answer they
   * are reconciled; at an answer with a start since the last, every user's
   * allow and the VM fence are sent again, since a start loads every anchor
   * empty. One ask at a time: a second waits on the first.
   */
  refreshHelpers(leaseRunToo = false): Promise<void> {
    return (this.refreshing ??= this.askHelpers(leaseRunToo).finally(() => (this.refreshing = null)));
  }

  private async askHelpers(leaseRunToo: boolean): Promise<void> {
    if (!this.helperDeclared()) {
      this.siblings = {};
      return;
    }
    const helper: SiblingSeen = await this.askHelper({ verb: "hello" }).then(
      (said) => ({ hello: said as { version: number; verbs: string[]; startedAt?: string } }),
      (e: Error) =>
        // A refusal it answered is a helper from before hello; anything else is one that isn't there.
        e.message.startsWith("the helper: ") && !(e instanceof HelperUnanswered)
          ? { problem: "its root helper answers no hello, so it is older than this agent: run scripts/setup-mac-host.sh again" }
          : { problem: `its root helper (${this.helperSocket}) does not answer: is com.laurence79.afk.mac-helper loaded?` },
    );
    const had = this.siblings.leaseRun;
    const leaseRun: SiblingSeen =
      leaseRunToo || !had || "problem" in had
        ? await this.askLeaseRun().then(
            (said) => ({ hello: said as { version: number; verbs: string[] } }),
            (e: Error) =>
              // One that ran and refused the verb is a lease-run from before hello; anything else says what failed (AFK-2671).
              e.message.startsWith("lease-run takes ")
                ? { problem: "its lease-run answers no hello, so it is older than this agent: run scripts/setup-mac-host.sh again" }
                : { problem: `its lease-run can't be asked: ${e.message}` },
          )
        : had;
    this.siblings = { helper, leaseRun };
    if (!("hello" in helper) || siblingProblem("helper", helper, HELPER_BASE)) return;
    const startedAt = helper.hello.startedAt ?? null;
    if (!this.leaseUsers) {
      const users = new LeaseUsers(path.join(this.work, "lease-users.json"), (req) => this.askHelper(req));
      try {
        await users.reconcile();
      } catch (e) {
        this.siblings = { helper: { problem: `its root helper could not be agreed with: ${(e as Error).message}` }, leaseRun };
        return;
      }
      this.leaseUsers = users;
      this.helperStartedAt = startedAt;
      // A drop the helper refused before this start is tried again: a session's user with no device left goes. One the
      // agent quit or lost the helper during was already out of the file, so reconcile deleted it as nobody's (AFK-2336).
      for (const { sessionId } of users.sessions()) await this.dropIfEmpty(sessionId);
      log(`simulator leases and builds run as lease users, through ${this.helperSocket}`);
      return;
    }
    if (startedAt === this.helperStartedAt) return;
    this.helperStartedAt = startedAt;
    log(`the root helper started again (${String(startedAt)}), with every anchor empty: fencing every lease user and VM again`);
    await this.leaseUsers.refence();
    if (this.vm && this.vmFences.size > 0) {
      await this.fenceVms().catch((e: Error) => {
        if (this.vm) this.vm.problem = `its helper fences no VMs (${e.message}): run scripts/setup-mac-host.sh again`;
      });
    }
  }

  /** Why each of this Mac's roles can't run now, by `ROLE_NEEDS`, and its Appium where WebDriverAgent can't start on this boot (AFK-5012). */
  unready(): Partial<Record<MacRoleName | "appium" | "upkeep", string>> {
    if (this.local || this.guest) return {};
    const vm = this.vm ? this.vm.problem : undefined;
    const out: Partial<Record<MacRoleName | "appium" | "upkeep", string>> = roleProblems(this.roles, this.siblings, this.helperDeclared(), vm);
    // The host's upkeep (AFK-2892): its drain holds a role back whatever else it reads.
    if (this.helperDeclared()) Object.assign(out, upkeepProblems(this.roles, this.upkeepDrain(), this.upkeepResult()));
    const wda = this.roles.includes("simulator") && !out.simulator ? this.wdaWatch().problem(this.boot) : null;
    if (wda) out.appium = wda;
    return out;
  }

  wdaWatch(): WdaWatch {
    return (this.wda ??= new WdaWatch(path.join(this.work, "wda.json")));
  }

  /**
   * Probe WebDriverAgent where one is due (AFK-5012): once on each boot,
   * after a lease's Appium failed to launch it, and every half hour while it
   * can't start. Only on a Mac whose leases run as lease users, one probe at
   * a time, and only with a simulator slot free, so no lease waits on it.
   * Where what the hub was told changes, the next poll waits on a hello.
   */
  checkWda(now = Date.now()): Promise<void> | null {
    if (this.wdaProbing) return this.wdaProbing;
    if (this.local || !this.leaseUsers || !this.boot || !this.roles.includes("simulator") || this.unready().simulator) return null;
    if ([...this.jobs.values()].filter((j) => j.kind === "simulator").length >= this.slots.sims) return null;
    const seen = this.wdaWatch().seen;
    const since = now - this.wdaTriedAt;
    const due =
      this.wdaTriedAt === 0
        ? seen?.boot !== this.boot || seen.problem !== null || this.wdaFailedAt > seen.at
        : (this.wdaFailedAt > this.wdaTriedAt && since >= WDA_RETRY_MS) || (seen?.boot === this.boot && seen.problem !== null && since >= WDA_REPROBE_MS);
    if (!due) return null;
    const boot = this.boot;
    this.wdaTriedAt = now;
    this.wdaProbing = (async () => {
      try {
        const problem = await this.probeWda();
        this.wdaWatch().record(boot, problem);
        log(problem ? `WebDriverAgent can't start on this boot, so this Mac takes no Appium leases: ${problem}` : "WebDriverAgent started on a probe: Appium leases are placed here");
      } catch (e) {
        log("probing WebDriverAgent:", (e as Error).message);
      }
      if (JSON.stringify(this.unready()) !== this.toldUnready) this.lastHello = 0;
    })().finally(() => (this.wdaProbing = null));
    return this.wdaProbing;
  }

  /**
   * One probe: a fresh iPhone on the iOS a lease gets by default, as a
   * lease user held for no session of afk's, Appium on it as for a lease,
   * and one session asked
   * for with a generous WebDriverAgent timeout. Everything it made goes,
   * the lease user with it. Null where the session was made; WebDriverAgent's
   * failure, as Appium said it, where it wasn't; a throw where something
   * before Appium's session failed, which says nothing of WebDriverAgent.
   */
  async wdaProbeOnce(): Promise<string | null> {
    const users = this.leaseUsers;
    if (!users || !this.probeDevice) throw new Error("no lease users, or no iPhone device type to probe on");
    const user = await users.forSession(WDA_PROBE_SESSION);
    const set = path.join(user.home, "sims");
    const sim = (args: string[], timeout?: number) => simctlAs(user.name, args, timeout);
    let udid = "";
    let appium: ChildProcess | null = null;
    let ports: { port: number; wda: number; mjpeg: number } | null = null;
    try {
      udid = (await sim(["--set", set, "create", "afk WDA probe", this.probeDevice.type, this.probeDevice.runtime], 180_000)).trim();
      await sim(["--set", set, "boot", udid]);
      await sim(["--set", set, "bootstatus", udid, "-b"], 180_000);
      const up = await startAppium(udid, set, user.name, async (p) => {
        ports = p;
        await users.appium(WDA_PROBE_SESSION, p, true);
      });
      appium = up.child;
      const res = await fetch(`http://127.0.0.1:${up.port}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capabilities: { alwaysMatch: { platformName: "iOS", "appium:wdaLaunchTimeout": WDA_PROBE_LAUNCH_MS } } }),
        signal: AbortSignal.timeout(WDA_PROBE_LAUNCH_MS + 60_000),
      });
      const said = (await res.json().catch(() => ({}))) as { value?: { sessionId?: string; message?: string } };
      if (res.ok && said.value?.sessionId) {
        await fetch(`http://127.0.0.1:${up.port}/session/${said.value.sessionId}`, { method: "DELETE", signal: AbortSignal.timeout(30_000) }).catch(() => {});
        return null;
      }
      return wdaProblem(said.value?.message ?? `Appium answered ${res.status}`, new Date());
    } finally {
      appium?.kill("SIGTERM");
      if (ports) await users.appium(WDA_PROBE_SESSION, ports, false).catch(() => {});
      if (udid) {
        await sim(["--set", set, "shutdown", udid]).catch(() => {});
        await sim(["--set", set, "delete", udid]).catch(() => {});
      }
      await users.drop(WDA_PROBE_SESSION).catch((e: Error) => log(`deleting the probe's lease user ${user.name}:`, e.message));
    }
  }

  /** A job of this role is refused, saying why, unless the role can run here, asked again first (AFK-2550). */
  async ready(role: MacRoleName): Promise<void> {
    if (this.local) return;
    await this.refreshHelpers();
    if (this.vm?.problem) await this.refreshVms();
    const why = this.unready()[role];
    if (why) throw new Error(`this Mac can't run it now: ${why}`);
  }

  /** Asked between polls: where what the hub was told can't run has changed, the next poll waits on a hello that says so. */
  async recheck(): Promise<void> {
    if (this.local) return;
    await this.refreshHelpers();
    if (this.vm?.problem) await this.refreshVms();
    this.tellUpkeepIdle();
    if (JSON.stringify(this.unready()) !== this.toldUnready) this.lastHello = 0;
  }

  /**
   * Whether this Mac builds in VMs (AFK-1682): it holds the VM role, has the
   * root helper (whose anchor fences the VMs), and setup has prepared it for
   * a VM runner (its directory, `VM_ROOT`). That is decided by the Mac, never
   * by whether the runner answers yet: at boot this agent, a LaunchDaemon,
   * usually starts before afk-console's session and the runner in it. So on
   * a prepared Mac a runner that is missing, or that this agent can't use, is
   * held as the reason, and builds fail with it rather than run on the host
   * unasked. `refreshVms` asks again at every hello and before each build.
   */
  async openVms(): Promise<void> {
    // Whether the helper has answered yet is not the question: a Mac that declares it fences its VMs (AFK-2568).
    if (!this.roles.includes("vm") || (!this.leaseUsers && !this.helperDeclared()) || this.local) return;
    if (!existsSync(VM_ROOT) && !existsSync(VM_SOCKET)) return;
    this.vm = { images: [], problem: "its VM runner has not answered yet" };
    await this.refreshVms();
  }

  /**
   * Ask the VM runner again, and hold what it says: its images, or why its
   * VMs can't be used. Once it can be used after it couldn't (at a start, or
   * a runner that came up after this agent), the job VMs it lists that this
   * agent doesn't hold go, and the helper's anchor is checked to fence VMs.
   */
  async refreshVms(): Promise<void> {
    const vm = this.vm;
    if (!vm) return;
    const was = vm.problem;
    const hello = (await askVm({ verb: "hello" }).answer.catch(() => null)) as VmHello | null;
    let problem = hello ? vmRunnerProblem(hello) : `its VM runner (${VM_SOCKET}) does not answer: is afk-console logged in to the GUI, and com.laurence79.afk.vm-runner loaded?`;
    if (hello?.images) vm.images = hello.images;
    if (!problem && was) {
      for (const name of ((await askVm({ verb: "list" }).answer.catch(() => [])) as string[])) {
        const job = name.replace(/^afk-job-/, "");
        if (!this.jobs.has(job)) await askVm({ verb: "delete", job }).answer.catch((e: Error) => log(`deleting ${name}:`, e.message));
      }
      problem = await this.fenceVms().then(
        () => null,
        (e: Error) => `its helper fences no VMs (${e.message}): run scripts/setup-mac-host.sh again`,
      );
    }
    vm.problem = problem;
    if (problem && problem !== was) log(`builds run only in VMs here, and none can run: ${problem}`);
    else if (!problem && was) log(`builds and tests run in VMs, through ${VM_SOCKET}: ${vm.images.map((i) => i.name).join(", ")}`);
  }

  /**
   * Hold the build users to the Mac's build budget (AFK-2409), as `holdSlot`
   * holds a slot: `SLOT_MAX_BYTES` per build slot, all repos together, since
   * a build user's slots are its own. Past it the repo built longest ago
   * loses its build user, and with it its checkouts and DerivedData, unless
   * it built within the hour or a job of it runs.
   */
  async holdBuilds(current: string, now = Date.now()): Promise<string[]> {
    const users = this.leaseUsers;
    if (!users) return [];
    const repos: SlotRepo[] = [];
    for (const b of users.builds()) repos.push({ key: b.repo, bytes: await users.size(b.repo).catch(() => 0), usedAt: b.usedAt });
    const out = slotEvictions(repos, current, now, this.slots.builds * SLOT_MAX_BYTES);
    for (const repo of out) {
      await users
        .dropRepo(repo, async (u) => ![...this.jobs.values()].some((j) => j.user === u.name))
        .then((gone) => gone && log(`${repo}'s build user removed to keep builds under ${Math.round((this.slots.builds * SLOT_MAX_BYTES) / 2 ** 30)} GB`))
        .catch((e: Error) => log(`removing ${repo}'s build user:`, e.message));
    }
    return out;
  }

  /**
   * Listen on this Mac's loopback for each port of a lander check's services
   * (AFK-910), on a port the kernel picks, and pass each connection back to
   * afk's side port, which connects it to the service. AFK-681's tunnel
   * turned round: afk names the forward, and reaches only what it registered
   * for it. Closed when the job ends, connections and all.
   */
  async openForwards(forward: NonNullable<BuildSpec["forward"]>, say: (s: string) => void, host = "127.0.0.1"): Promise<{ listening: LocalForward[]; close: () => void }> {
    const servers: ReturnType<typeof createServer>[] = [];
    const sockets = new Set<Socket>();
    const listening: LocalForward[] = [];
    const close = () => {
      for (const s of sockets) s.destroy();
      for (const srv of servers) srv.close();
    };
    try {
      for (const svc of forward.services) {
        for (const port of svc.ports) {
          const streamPath = `/mac-forward/${encodeURIComponent(forward.id)}/${encodeURIComponent(svc.name)}/${port}`;
          const srv = createServer((client) => {
            sockets.add(client);
            client.on("close", () => sockets.delete(client));
            this.forwardConnection(client, { path: streamPath, port: forward.port ?? null }, (why) => say(`▸ ${svc.name}:${port}: ${why}\n`));
          });
          servers.push(srv);
          const localPort = await new Promise<number>((resolve, reject) => {
            srv.once("error", reject);
            srv.listen(0, host, () => resolve((srv.address() as { port: number }).port));
          });
          listening.push({ service: svc.name, port, localPort });
          say(`▸ ${svc.name}:${port} on ${host}:${localPort}\n`);
        }
      }
    } catch (e) {
      close();
      throw e;
    }
    return { listening, close };
  }

  /** One connection to a forwarded service: dial afk's side port and pass bytes both ways until either side closes. */
  forwardConnection(client: Socket, args: { path: string; port: number | null }, warn: (why: string) => void = () => {}): void {
    const early: Buffer[] = [];
    const hold = (d: Buffer) => early.push(d);
    client.on("data", hold);
    const ws = this.dial(args);
    const end = () => {
      client.destroy();
      try {
        ws.close();
      } catch {
        // Closed.
      }
    };
    client.on("close", end);
    client.on("error", end);
    opened(ws).then(
      () => {
        client.off("data", hold);
        // A Buffer here sits on an ArrayBuffer, never a SharedArrayBuffer, which TypeScript 7's lib.dom has a WebSocket's send ask for (AFK-8638).
        for (const d of early.splice(0)) ws.send(d as Uint8Array<ArrayBuffer>);
        client.on("data", (d: Buffer) => ws.send(d as Uint8Array<ArrayBuffer>));
        ws.onmessage = (m: MessageEvent) => {
          client.write(Buffer.from(m.data as ArrayBuffer));
        };
        ws.onclose = (e: CloseEvent) => {
          // afk closes 1000 or 1005 when the service hung up; any other code says why it never reached it.
          if (e.code !== 1000 && e.code !== 1005) warn(`afk closed the connection ${e.code}${e.reason ? `: ${e.reason}` : ""}`);
          end();
        };
        ws.onerror = end;
      },
      (e: Error) => {
        warn(e.message);
        end();
      },
    );
  }

  /** Fetch the commit from afk's remote into this Mac's cache, with the Mac's token: the cache's bare repo, and the commit's sha. */
  async fetchCommit(spec: BuildSpec, say: (s: string) => void): Promise<{ bare: string; sha: string }> {
    const bare = path.join(WORK, "git", spec.repo.slug, `${spec.repo.name}.git`);
    if (!existsSync(bare)) {
      mkdirSync(bare, { recursive: true });
      await run("git", ["init", "--bare", "-q", bare]);
    }
    say(`▸ fetch ${spec.repo.remotePath}\n`);
    await withFetchCredential(this.cfg.coordinator, this.cfg.token, (env) =>
      run("git", ["-C", bare, "fetch", "-q", "--prune", `${this.cfg.coordinator}${spec.repo.remotePath}`, "+refs/heads/*:refs/remotes/afk/*"], { env, timeout: 600_000 }),
      this.cfg.door ?? null,
    );
    const sha = (await run("git", ["-C", bare, "rev-parse", "--verify", refToResolve(spec.ref)]).catch(() => {
      throw new Error(`${spec.ref} is not on afk's remote for ${spec.repo.slug}/${spec.repo.name}: push it first`);
    })).trim();
    return { bare, sha };
  }

  /** Check the fetched commit out in the slot as this agent. */
  async checkout(spec: BuildSpec, { bare, sha }: { bare: string; sha: string }, slotDir: string, say: (s: string) => void): Promise<void> {
    const checkout = path.join(slotDir, "src", spec.repo.slug, spec.repo.name);
    if (!existsSync(path.join(checkout, ".git"))) {
      await removeTree(checkout);
      mkdirSync(path.dirname(checkout), { recursive: true });
      await run("git", ["-C", bare, "worktree", "prune"]);
      await run("git", ["-C", bare, "worktree", "add", "-f", "--detach", checkout, sha]);
    } else {
      await run("git", ["-C", checkout, "checkout", "-q", "--force", "--detach", sha]);
      // Ignored files stay: node_modules and the like are the slot's warmth.
      await run("git", ["-C", checkout, "clean", "-q", "-ffd"]);
    }
    say(`  at ${sha}\n`);
  }

  /**
   * Check the fetched commit out in the build user's slot as the build user
   * (AFK-2409). The fetch is this agent's, since it takes the token; the
   * user gets the commit as a git bundle in its staging directory, from the
   * last commit handed to it where its repo still has that, else whole. Its
   * checkout keeps its ignored files, the slot's warmth, as this agent's does.
   */
  async checkoutAs(user: LeaseUserHeld, shell: BuildShell, spec: BuildSpec, { bare, sha }: { bare: string; sha: string }, env: BuildEnv, say: (s: string) => void): Promise<void> {
    const repo = `${spec.repo.slug}/${spec.repo.name}`;
    const git = (args: string[]) => runIn(user.name, "/usr/bin/git", ["-C", shell.checkout, ...args], { cwd: user.home, env, timeout: 600_000 });
    await runIn(user.name, "/bin/mkdir", ["-p", shell.checkout], { cwd: user.home, env });
    if (!(await git(["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false))) {
      await git(["rev-parse", "--git-dir"]).catch(() => git(["init", "-q"]));
      const prior = user.handed?.[shell.slotDir] ?? null;
      await this.handOver(user, bare, sha, prior, git).catch(async (e: Error) => {
        if (!prior) throw e;
        say(`  handing over the whole history, since ${e.message.split("\n")[0]}\n`);
        await this.handOver(user, bare, sha, null, git);
      });
    }
    await git(["checkout", "-q", "--force", "--detach", sha]);
    // Ignored files stay: node_modules and the like are the slot's warmth.
    await git(["clean", "-q", "-ffd"]);
    this.leaseUsers?.handed(repo, shell.slotDir, sha);
    say(`  at ${sha}\n`);
  }

  /** One commit to a build user, as a bundle staged for it (AFK-2099's way in): from `prior` on, or whole. */
  async handOver(user: LeaseUser, bare: string, sha: string, prior: string | null, git: (args: string[]) => Promise<string>): Promise<void> {
    const ref = `refs/afk/handover-${randomBytes(6).toString("hex")}`;
    const incoming = path.join(WORK, "incoming");
    mkdirSync(incoming, { recursive: true });
    const made = mkdtempSync(path.join(incoming, "handover-"));
    let staged: string | null = null;
    try {
      await run("git", ["-C", bare, "update-ref", ref, sha]);
      const from = prior && prior !== sha && (await run("git", ["-C", bare, "cat-file", "-e", `${prior}^{commit}`]).then(() => true, () => false)) ? ["--not", prior] : [];
      const file = path.join(made, "handover.bundle");
      await run("git", ["-C", bare, "bundle", "create", file, ref, ...from]);
      chmodSync(file, 0o644);
      staged = stageForLease(made, user.staging);
      await git(["fetch", "-q", path.join(staged, "handover.bundle"), `${ref}:${ref}`]);
      await git(["update-ref", "-d", ref]).catch(() => "");
    } finally {
      await run("git", ["-C", bare, "update-ref", "-d", ref]).catch(() => "");
      if (staged) unstageForLease(staged, path.join(incoming, `back-${randomBytes(6).toString("hex")}`));
      else rmSync(made, { recursive: true, force: true });
    }
  }

  /**
   * A delivery's archive (AFK-645): archived at its build number with the
   * job's identity, exported for App Store Connect with its profiles, then
   * validated with App Store Connect's key, or uploaded. Where the material
   * holds one profile, it signs the app whatever profile the project names
   * (an afk-made profile need not share the project's name); with several,
   * the project's own names must match them. The .ipa is kept two days, as a
   * build's app is. Every command is the place's, the archive made in its
   * scratch and the .ipa brought out (AFK-2551).
   */
  async archive(jobId: string, spec: BuildSpec, base: string[], signing: Signing, place: BuildPlace): Promise<Record<string, unknown>> {
    const a = spec.archive!;
    if (!/^\d+(\.\d+){0,2}$/.test(a.buildNumber)) throw new Error(`${a.buildNumber} is not a build number`);
    if (!signing.teamId) throw new Error("the signing material has no profile naming its team");
    const keep = path.join(WORK, "builds", jobId);
    await removeTree(keep);
    mkdirSync(keep, { recursive: true });
    const work = place.scratch("archive", jobId);
    const sh = (argv: string[], input?: string, more: Record<string, string> = {}, timeout?: number) => place.run(argv, { cwd: place.home, input, more, timeout });
    if (work !== keep) {
      await place.remove(work);
      await sh(["/bin/mkdir", "-p", work]);
    }
    try {
      const archive = path.join(work, "app.xcarchive");
      const one = signing.profiles.length === 1 ? signing.profiles[0] : null;
      await place.run(
        [
          "/usr/bin/xcrun",
          "xcodebuild",
          ...base,
          "-destination",
          "generic/platform=iOS",
          "-archivePath",
          archive,
          `CURRENT_PROJECT_VERSION=${a.buildNumber}`,
          ...(one ? ["CODE_SIGN_STYLE=Manual", `CODE_SIGN_IDENTITY=${signing.identity}`, `DEVELOPMENT_TEAM=${signing.teamId}`, `PROVISIONING_PROFILE_SPECIFIER=${one.uuid}`] : []),
          "archive",
        ],
        { label: `xcodebuild archive (build ${a.buildNumber})` },
      );
      const exported = await exportAndCheck(a, archive, work, signing, place);
      // The .ipa is kept here, out of the place's reach, as a build's app is.
      await place.bringOut(path.join(work, "export"), exported.ipa, path.join(keep, "export"), "file");
      return checked(exported, a);
    } finally {
      if (work !== keep) await place.remove(work).catch(() => "");
    }
  }

  /**
   * A delivery's archive made unsigned in a place that signs after, a VM
   * (AFK-2503): archived at its build number with no identity, and brought
   * out by the bring-out rule into `builds/<job>/work`, where
   * `exportOnHost` signs, exports and checks it once the place has gone.
   */
  async archiveUnsigned(jobId: string, spec: BuildSpec, base: string[], place: BuildPlace): Promise<string> {
    const a = spec.archive!;
    const keep = path.join(WORK, "builds", jobId);
    await removeTree(keep);
    const work = place.scratch("archive", jobId);
    await place.remove(work);
    await place.run(["/bin/mkdir", "-p", work], { cwd: place.home });
    const archive = path.posix.join(work, "app.xcarchive");
    await place.run(["/usr/bin/xcrun", "xcodebuild", ...base, "-destination", "generic/platform=iOS", "-archivePath", archive, `CURRENT_PROJECT_VERSION=${a.buildNumber}`, "archive"], {
      label: `xcodebuild archive (build ${a.buildNumber})`,
    });
    if (!(await place.isDir(archive))) throw new Error("the archive should have made app.xcarchive, and it is not there");
    return place.bringOut(work, "app.xcarchive", path.join(keep, "work"));
  }

  /**
   * A place's unsigned archive signed, exported and validated or uploaded
   * on the host (AFK-2503), as this agent, from the job's own keychain,
   * after the place has gone: no key ever entered it. The app in it is
   * signed as a VM's development build is (`signOnHost`), with its
   * profile's entitlements, and the export then re-signs it for App Store
   * Connect from that signature, as it does an archive Xcode signed. The
   * archive came from the place and is untrusted: codesign and the export
   * read it as data, and nothing in it runs here. The export and altool are
   * this Mac's own Xcode's: the place's Xcode where this Mac has it, else
   * its selected one. The .ipa is kept in `builds/<job>/export`.
   */
  async exportOnHost(a: NonNullable<BuildSpec["archive"]>, archive: string, signing: Signing, xcodeVersion: string | null, line: JobLine, held: Held): Promise<Record<string, unknown>> {
    await signOnHost(await archivedApp(archive), signing, line.say);
    const xcode = (xcodeVersion ? xcodeFor(this.xcodes, xcodeVersion) : null) ?? xcodeFor(this.xcodes, undefined);
    if (!xcode) throw new Error("this Mac exports an archive with an Xcode of its own, and has none");
    const work = path.dirname(archive);
    const host = new HostExport(work, { ...process.env, CI: "1", DEVELOPER_DIR: path.join(xcode.path, "Contents", "Developer") }, line);
    const stop = held.stop;
    held.stop = async () => {
      await stop();
      host.stop();
    };
    const exported = await exportAndCheck(a, archive, work, signing, host);
    const keep = path.dirname(work);
    await removeTree(path.join(keep, "export"));
    renameSync(path.join(work, "export"), path.join(keep, "export"));
    await removeTree(work);
    return checked(exported, a);
  }

  /**
   * The app the scheme's build made, brought out of the place so the next
   * build cannot change it (AFK-695). Where it is comes from the scheme's own
   * build settings, so a second scheme built in the same DerivedData never
   * hands back the first one's app; a scheme whose app is not there fails the
   * job. Its bundle id is read here, from the copy the bring-out rule kept.
   */
  async products(jobId: string, spec: BuildSpec, base: string[], place: BuildPlace): Promise<Record<string, unknown>> {
    const argv = ["/usr/bin/xcrun", "xcodebuild", ...withoutActions(base), "-sdk", spec.sdk ?? "iphonesimulator", "-showBuildSettings", "-json"];
    const settings = JSON.parse(await place.run(argv, { timeout: 180_000 })) as TargetSettings[];
    const own = schemeApp(settings, spec.scheme!);
    if (!own) return { app: null };
    if ("error" in own) throw new Error(own.error);
    if (!(await place.isDir(path.join(own.dir, own.name)))) throw new Error(`scheme ${spec.scheme} should have made ${own.name} at ${own.dir}, and it is not there`);
    const keep = path.join(WORK, "builds", jobId);
    await removeTree(keep);
    mkdirSync(keep, { recursive: true });
    const app = await place.bringOut(own.dir, own.name, keep);
    const bundleId = (await run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(app, "Info.plist")]).catch(() => "")).trim();
    return { app, product: own.name, bundleId: bundleId || null };
  }

  /**
   * A journey run (AFK-1858): the scheme built for the simulator, then
   * `JOURNEY_SCRIPT` in the place, which boots a fresh device, installs the
   * app, starts the companion (and Appium, on ports this agent picks and the
   * place's fence lets through) and runs the product's command. The command's
   * report, where it declares one, is brought out whatever the command's exit,
   * and kept for afk to fetch: a failed run's report is the one that names
   * the journey that failed.
   */
  async runJourney(jobId: string, spec: BuildSpec, place: BuildPlace, runEnv: Record<string, string>, fenced: number[], result: Record<string, unknown>): Promise<void> {
    const journey = spec.journey!;
    const base = [
      ...(spec.workspace ? ["-workspace", spec.workspace] : spec.project ? ["-project", spec.project] : []),
      "-scheme",
      spec.scheme!,
      "-configuration",
      spec.configuration ?? "Debug",
      "-derivedDataPath",
      place.derived,
      ...(spec.extraArgs ?? []),
    ];
    const sdk = spec.sdk ?? "iphonesimulator";
    await place.run(["/usr/bin/xcrun", "xcodebuild", ...base, "-sdk", sdk, "-destination", spec.destination ?? "generic/platform=iOS Simulator", "build"], { label: "xcodebuild build" });
    const settings = JSON.parse(await place.run(["/usr/bin/xcrun", "xcodebuild", ...base, "-sdk", sdk, "-showBuildSettings", "-json"], { timeout: 180_000 })) as TargetSettings[];
    const own = schemeApp(settings, spec.scheme!);
    if (!own) throw new Error(`scheme ${spec.scheme} makes no app to run a journey against`);
    if ("error" in own) throw new Error(own.error);
    const app = path.posix.join(own.dir, own.name);
    if (!(await place.isDir(app))) throw new Error(`scheme ${spec.scheme} should have made ${own.name} at ${own.dir}, and it is not there`);
    const bundleId = (await place.run(["/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", path.posix.join(app, "Info.plist")]).catch(() => "")).trim() || null;
    Object.assign(result, { product: own.name, bundleId });
    const tools = await place.journeyTools(journey.appium, !!journey.record);
    let appium: Parameters<typeof journeyEnv>[0]["appium"] = null;
    if (tools.appium) {
      const [port, wda, mjpeg] = [await freePort(), await freePort(), await freePort()];
      // A build user reaches only the loopback ports its fence lets through (AFK-2409).
      await place.fence([...fenced, port, wda, mjpeg], true);
      fenced.push(port, wda, mjpeg);
      const set = place.scratch("sims", jobId);
      appium = { node: tools.appium.node, script: tools.appium.script, home: tools.appium.home, port, caps: JSON.stringify(appiumCaps("__AFK_UDID__", set, tools.appium.wda, { wda, mjpeg })) };
    }
    const set = place.scratch("sims", jobId);
    // A recording (AFK-1864): afk's kit put in the place, and what it records left beside the set.
    const record = journey.record ? { kit: await place.putKit(jobId, kitFiles(spec.kit)), node: tools.node, out: `${set}-record` } : null;
    const env = journeyEnv({ jobId, run: journey.run, device: journey.device, set, app, bundleId, companion: tools.companion, appium, record });
    let passed = false;
    try {
      await place.run(["/bin/bash", "-c", JOURNEY_SCRIPT], { label: `journeys on ${journey.device}`, more: { ...runEnv, ...env } });
      passed = true;
    } finally {
      if (journey.report) await this.keepReport(jobId, journey.report, place, result);
      if (record && journey.record) await this.composeRecord(jobId, journey.record, { ...record, tools: tools.compose! }, passed, place, result);
    }
  }

  /**
   * A recording composed in its own place (AFK-3651), whatever the run's
   * exit, since a failed run's result names the step it failed in: afk's
   * `job-compose.ts` from the kit, on the place's node, as the place's own
   * user, reads what the run left and writes only the clip and what it came
   * to. That folder alone is brought out by the bring-out rule and kept for
   * afk to fetch. What the run left is removed with the place's other
   * files, and never leaves it.
   */
  async composeRecord(
    jobId: string,
    spec: NonNullable<NonNullable<BuildSpec["journey"]>["record"]>,
    record: { kit: string; node: string; out: string; tools: ComposeTools },
    passed: boolean,
    place: BuildPlace,
    result: Record<string, unknown>,
  ): Promise<void> {
    const composed = `${record.out}-composed`;
    try {
      if (!(await place.isDir(record.out))) return;
      await place.run([record.node, path.posix.join(record.kit, "job-compose.ts")], {
        label: "composing the recording",
        cwd: place.home,
        more: composeEnv(spec, { record: record.out, composed, passed, tools: record.tools }),
      });
      mkdirSync(path.join(WORK, "results"), { recursive: true });
      const into = mkdtempSync(path.join(WORK, "results", `.composed-${safeJobId(jobId)}-`));
      try {
        const brought = await place.bringOut(path.posix.dirname(composed), path.posix.basename(composed), into, "dir");
        const kept = keptComposed(jobId);
        await removeTree(kept);
        renameSync(brought, kept);
        result.composed = true;
      } finally {
        rmSync(into, { recursive: true, force: true });
      }
    } catch (e) {
      log(`journey ${jobId}'s recording wasn't composed:`, (e as Error).message);
    } finally {
      await place.remove(record.out).catch(() => {});
      await place.remove(composed).catch(() => {});
    }
  }

  /** A journey's report brought out of its place by the bring-out rule, and kept as a plain file afk fetches, or nothing where the command wrote none. */
  async keepReport(jobId: string, report: string, place: BuildPlace, result: Record<string, unknown>): Promise<void> {
    const at = path.posix.join(place.src, report);
    const exists = await place.run(["/bin/test", "-f", at], { cwd: place.home }).then(
      () => true,
      () => false,
    );
    if (!exists) return;
    mkdirSync(path.join(WORK, "results"), { recursive: true });
    const into = mkdtempSync(path.join(WORK, "results", `.report-${safeJobId(jobId)}-`));
    try {
      const out = await place.bringOut(path.posix.dirname(at), path.posix.basename(at), into, "file");
      const kept = keptReport(jobId);
      rmSync(kept, { force: true });
      renameSync(out, kept);
      result.report = true;
    } catch (e) {
      log(`journey ${jobId}'s report wasn't brought out:`, (e as Error).message);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  }

  // ── Simulator leases ──────────────────────────────────────────────────────

  async lease(job: MacRunJob): Promise<void> {
    const spec = job.spec as unknown as LeaseSpec;
    const slot = this.freeSlot("sims");
    const sessionId = spec.sessionId ?? job.id;
    // On a Mac with the root helper, as the session's lease user (AFK-1005), and never as this agent (AFK-2568).
    await this.ready("simulator");
    // Nor with Appium where WebDriverAgent can't start on this boot (AFK-5012): placed before the hub heard.
    const noWda = spec.appium ? this.unready().appium : undefined;
    if (noWda) throw new Error(`this Mac can't run it now: ${noWda}`);
    const users = this.local ? null : this.leaseUsers;
    if (!users && !this.local && !this.guest && !this.helperDeclared()) throw new Error(`this Mac can't run it: ${NO_HELPER}`);
    if (!users && !this.local && this.helperDeclared()) throw new Error("this Mac runs the root helper, and its leases never run as this agent: the helper has not answered yet");
    // Held before it takes its user, so no drop reads the session as idle while it does (AFK-2336).
    this.jobs.set(job.id, { kind: "simulator", slot, stop: async () => {}, sessionId, user: null });
    const user = users
      ? await users.forSession(sessionId).catch((e: Error) => {
          this.jobs.delete(job.id);
          throw e;
        })
      : null;
    const set = user ? path.join(user.home, "sims") : this.local && spec.localSet ? spec.localSet : path.join(WORK, "sims", sessionId);
    if (!user) {
      mkdirSync(set, { recursive: true });
      touch(set);
    }
    const sim = (args: string[], timeout?: number) => simctlAs(user?.name, args, timeout);
    let companion: ChildProcess | null = null;
    let appium: ChildProcess | null = null;
    let appiumPorts: { port: number; wda: number; mjpeg: number } | null = null;
    let udid = "";
    // Its memory, read from the moment it is leased until it is given back (AFK-9846).
    let memory: MemoryWatch | null = null;
    // A lease user's companion binds in its staging directory, and this agent connects only to the socket pinned from it (AFK-2099).
    const socket = companionSocket(job.id);
    const staged = user ? path.join(user.staging, path.basename(socket)) : null;
    const stop = async () => {
      const held = this.jobs.get(job.id);
      this.jobs.delete(job.id);
      // Read a last time while its device and companions still run.
      const watch = memory;
      memory = null;
      const peak = (await watch?.finish()) ?? null;
      for (const r of held?.reach?.values() ?? []) r.close();
      companion?.kill("SIGTERM");
      appium?.kill("SIGTERM");
      if (appiumPorts) {
        const p = appiumPorts;
        appiumPorts = null;
        await users?.appium(sessionId, p, false).catch(() => {});
      }
      for (const [r, sig] of held?.recorders ?? []) r.kill(sig);
      rmSync(socket, { force: true });
      if (staged) rmSync(staged, { force: true });
      if (udid) await sim(["--set", set, "shutdown", udid]).catch(() => {});
      if (user) users!.touch(sessionId);
      else touch(set);
      await this.released(job.id, peak);
      // A discard deletes the device before the lease is stopped: its session's last device gone, its user goes too (AFK-1005).
      if (user) await this.dropIfEmpty(sessionId);
    };
    this.jobs.set(job.id, { kind: "simulator", slot, stop, socket, sessionId, user: user?.name ?? null });
    try {
      const tools = user ? leaseTools() : await ensureIdbTools();
      const device = await leaseDevice(spec, { set, asUser: !!user, sim, simctl, own: this.ownXcode() });
      udid = device.udid;
      const { name, runtime, note } = device;
      await sim(["--set", set, "boot", udid]).catch((e: Error) => {
        if (!/current state: Booted/i.test(e.message)) throw e;
      });
      await sim(["--set", set, "bootstatus", udid, "-b"], 180_000);
      companion = await startCompanion(tools.companion, udid, set, staged ?? socket, user?.name);
      if (staged) pinLeaseSocket(staged, socket, user!.uid);
      companion.on("exit", () => {
        if (this.jobs.has(job.id)) void stop();
      });
      const held = this.jobs.get(job.id);
      if (held) Object.assign(held, { udid, set, runtime });
      if (spec.appium) {
        // Appium dies with its lease, and its lease with it (AFK-695). As a lease user, it runs as that user too (AFK-1762).
        // As a lease user, its anchor lets this agent reach it, and it reach its WebDriverAgent and that agent's
        // MJPEG stream, on loopback, while it runs (LeaseUsers.appium).
        const fence = user
          ? async (p: { port: number; wda: number; mjpeg: number }) => {
              appiumPorts = p;
              await users!.appium(sessionId, p, true);
            }
          : undefined;
        const up = await startAppium(udid, set, user?.name, fence, (text) => {
          if (!WDA_FAILED.test(text)) return;
          // A probe follows, which decides whether this Mac goes on taking Appium leases (AFK-5012).
          if (this.wdaFailedAt < Date.now() - 1_000) log(`lease ${job.id}'s Appium says WebDriverAgent failed to launch`);
          this.wdaFailedAt = Date.now();
        });
        appium = up.child;
        if (held) held.appium = up.port;
        appium.on("exit", () => {
          if (this.jobs.has(job.id)) void stop();
        });
      }
      const scale = await deviceScale(set, udid, user?.name).catch(() => null);
      const result = { udid, name, set, ...(runtime ? { runtime } : {}), ...(scale ? { scale } : {}), ...(spec.appium ? { appium: true } : {}), ...(user ? { leaseUser: user.name } : {}), ...(note ? { note } : {}) };
      if (!(await this.reportLeased(job.id, result))) {
        // afk ended it while the report was on its way: give the device back.
        log(`lease ${job.id} ended in afk before its report landed; shutting ${name} down`);
        await stop();
        return;
      }
      log(`leased ${name} (${udid}) for ${spec.sessionId ?? "?"}`);
      const launchd = user ? null : launchdSimOf(await run("/bin/ps", ["-axo", "pid=,args="]).catch(() => ""), udid);
      // Not where it was given back meanwhile: its stop has run, and nothing would stop this.
      if (this.jobs.has(job.id)) memory = this.leaseMemory(user, () => [launchd, companion?.pid, appium?.pid]).start();
    } catch (e) {
      this.jobs.delete(job.id);
      companion?.kill("SIGTERM");
      appium?.kill("SIGTERM");
      rmSync(socket, { force: true });
      if (staged) rmSync(staged, { force: true });
      if (udid) await sim(["--set", set, "shutdown", udid]).catch(() => {});
      throw e;
    }
  }

  /**
   * A session whose lease user holds no device any more, and nothing of
   * which runs here, has its user deleted (AFK-1005): it discarded its last
   * device. A user with a device kept is left for afk to say when its
   * session can never come back.
   */
  async dropIfEmpty(sessionId: string): Promise<void> {
    const owner = this.leaseUsers?.ofSession(sessionId);
    if (!owner || this.runs(sessionId)) return;
    // Asked again on the taking chain, jobs last, so a lease that arrives while the list runs keeps the user (AFK-2336).
    const idle = async (u: LeaseUser) => {
      const listed = await simctlAs(u.name, ["--set", path.join(u.home, "sims"), "list", "devices", "-j"], 30_000).catch(() => null);
      return listed !== null && parseDevices(listed).length === 0 && !this.runs(sessionId);
    };
    await this.leaseUsers!.drop(sessionId, idle).catch((e: Error) => log(`deleting ${owner.name}:`, e.message));
  }

  /** Whether anything of the session's runs here, a lease still taking its user included. */
  runs(sessionId: string): boolean {
    if (sessionId === WDA_PROBE_SESSION && this.wdaProbing) return true;
    return [...this.jobs.values()].some((j) => j.sessionId === sessionId);
  }

  // ── Short commands ────────────────────────────────────────────────────────

  /**
   * Every short task afk can send, by action (AFK-1096): typed off afk's
   * `MacTasks`, so a task it adds that isn't handled here fails the
   * typecheck. Each handler still checks what actually arrives.
   */
  readonly handlers: { [A in MacAction]: (args: MacTasks[A]["args"]) => Promise<MacTasks[A]["result"]> } = {
    send: (a) => this.send(a),
    receive: (a) => this.receive(a),
    discard: async (args) => {
      const set = String(args.set ?? "");
      if (!set) return { discarded: false };
      const owner = this.leaseUsers?.ownerOfSet(set) ?? null;
      await simctlAs(owner?.name, ["--set", set, "shutdown", String(args.udid)]).catch(() => {});
      await simctlAs(owner?.name, ["--set", set, "delete", String(args.udid)]).catch(() => {});
      if (owner?.sessionId) await this.dropIfEmpty(owner.sessionId);
      return { discarded: true };
    },
    fence: async (args) => {
      if (!this.leaseUsers || typeof args.sessionId !== "string") return { fenced: 0 };
      const printers = (Array.isArray(args.printers) ? args.printers : []).filter((p) => typeof p?.host === "string" && Number.isInteger(p.port));
      return { fenced: await this.leaseUsers.fence(args.sessionId, printers) };
    },
    stream: (a) => this.stream(a),
    tunnel: (a) => this.tunnel(a),
    print: (a) => print(a),
    till: (a) => tillTask(a),
    record: (a) => this.record(a),
    recording: (a) => this.fetchTake(a),
    reach: (a) => this.reach(a),
    sim: (a) => this.simOp(a),
  };

  async task(action: string, args: unknown): Promise<Record<string, unknown> | object> {
    if (!Object.hasOwn(this.handlers, action)) throw new Error(`this agent does not know ${action}: it may need updating`);
    return (this.handlers[action as MacAction] as (args: unknown) => Promise<object>)(args);
  }

  /**
   * One operation on a lease's own device (AFK-996): boot it, open a URL,
   * take a screenshot, read or write its clipboard, add a root certificate
   * to its keychain, or grant, revoke or reset a privacy permission. afk
   * names the lease by its job; the device and its set are this agent's.
   */
  async simOp(args: MacTasks["sim"]["args"]): Promise<MacTasks["sim"]["result"]> {
    const lease = this.held(args.jobId);
    if (!lease.udid || !lease.set) throw new Error(`lease ${lease.id} has no device up yet`);
    const op = String(args.op ?? "");
    const needsFile = op === "screenshot" || op === "add-root-cert";
    const owner = lease.user ? this.leaseUsers?.ownerOfSet(lease.set) : null;
    // A lease user's files meet this agent's in its staging directory, which no other user can enter (AFK-1005).
    const dir = needsFile && !owner ? mkdtempSync(path.join(tmpdir(), "afk-simop-")) : "";
    const stem = owner ? path.join(owner.staging, `simop-${randomBytes(6).toString("hex")}`) : "";
    const file = op === "screenshot" ? (owner ? `${stem}.png` : path.join(dir, "screen.png")) : op === "add-root-cert" ? (owner ? `${stem}.crt` : path.join(dir, "root.crt")) : "";
    try {
      const calls = simOpCalls({ set: lease.set, udid: lease.udid }, op, args, file);
      if (op === "add-root-cert") {
        const cert = Buffer.from(String(args.certificate ?? ""), "base64");
        if (cert.length === 0 || cert.length > 64 * 1024) throw new Error("add-root-cert needs certificate: a PEM or DER certificate as base64, at most 64 KB");
        // A lease user reads it as anyone but its owner; only it and this agent can enter its staging directory.
        // Never through a link a lease user put at the name first (AFK-2099).
        const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, owner ? 0o644 : 0o600);
        try {
          writeFileSync(fd, cert);
        } finally {
          closeSync(fd);
        }
      }
      // A lease user's clipboard goes through the root helper (AFK-2688), after simOpCalls has checked the text.
      const viaHelper = pasteboardRequest(owner?.name, op, lease.udid, args);
      if (viaHelper) {
        const said = (await this.leaseUsers!.helper(viaHelper)) as { text?: string };
        log(`${op} on lease ${lease.id}`);
        return op === "pbpaste" ? { text: String(said?.text ?? "") } : { done: op };
      }
      let out = "";
      for (const [i, c] of calls.entries()) {
        try {
          out = await simctlWith(c.argv, c.input, c.timeout ?? 60_000, lease.user);
        } catch (e) {
          // `boot` on a booted device: the state asked for.
          if (op === "boot" && i === 0 && /current state: Booted/i.test((e as Error).message)) continue;
          throw e;
        }
      }
      log(`${op} on lease ${lease.id}`);
      if (op === "screenshot") return { png: (owner ? readLeaseFile(file, owner.uid) : readFileSync(file)).toString("base64"), at: new Date().toISOString() };
      if (op === "pbpaste") return { text: out };
      return { done: op };
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
      if (file && owner) rmSync(file, { force: true });
    }
  }

  /** Send a device's picture to afk's side port for one viewer, until either side closes. */
  async stream(args: MacTasks["stream"]["args"]): Promise<MacTasks["stream"]["result"]> {
    const tools = this.leaseUsers ? leaseTools() : await ensureIdbTools();
    const url = streamUrl(this.cfg.coordinator, this.local, typeof args.port === "number" ? args.port : null, String(args.path));
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.cfg.token}` }, ...this.through() } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("could not reach afk's side port"));
    });
    const set = String(args.set ?? "");
    const owner = set ? (this.leaseUsers?.ownerOfSet(set) ?? null) : null;
    const c = asUser(owner?.name, owner ? leaseTools().simVideo : tools.simVideo, [
      "stream",
      ...(set ? ["--set", set] : []),
      "--udid",
      String(args.udid),
      "--encoding",
      "mjpeg",
      "--scale",
      String(args.scale ?? 0.5),
      "-",
    ]);
    const child = spawn(c.file, c.args, { stdio: ["pipe", "pipe", "ignore"] });
    child.stdout?.on("data", (d: Buffer) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(d as Uint8Array<ArrayBuffer>);
    });
    const end = () => {
      child.stdin?.end();
      child.kill("SIGTERM");
      try {
        ws.close();
      } catch {
        // Closed.
      }
    };
    ws.onclose = end;
    child.on("exit", end);
    return { streaming: true };
  }

  /**
   * Let a lease reach a port on its session's machine (AFK-896): listen on
   * this Mac's loopback, which its simulator shares, and pass each
   * connection back through afk's side port, keyed by the lease's job. afk
   * names only the job and the port; the listener is this agent's, and
   * closes with the lease. Asked again for a port, it answers the same one.
   */
  async reach(args: MacTasks["reach"]["args"]): Promise<MacTasks["reach"]["result"]> {
    const lease = this.held(args.jobId);
    const held = this.jobs.get(lease.id)!;
    const port = Number(args.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${String(args.port).slice(0, 20)} is not a port`);
    held.reach ??= new Map();
    const had = held.reach.get(port);
    if (had) return { localPort: had.localPort };
    const opened = await this.openForwards(
      { id: lease.id, services: [{ name: String(args.service ?? "session"), ports: [port] }], port: typeof args.sidePort === "number" ? args.sidePort : null },
      (s) => log(`lease ${lease.id}: ${s.trim()}`),
    );
    const localPort = opened.listening[0].localPort;
    // The lease may have ended while the listener came up.
    if (this.jobs.get(lease.id) !== held) {
      opened.close();
      throw new Error(`no lease ${lease.id} on this Mac`);
    }
    // A lease user's anchor lets it reach this listener, and only while it is open (AFK-1005).
    const close = () => {
      opened.close();
      void this.leaseUsers?.port(held.sessionId, localPort, false).catch(() => {});
    };
    held.reach.set(port, { localPort, close });
    if (held.user) await this.leaseUsers?.port(held.sessionId, localPort, true);
    return { localPort };
  }

  /** A websocket to afk's side port for one stream afk asked for, with this Mac's token. */
  dial(args: MacDialBack): WebSocket {
    const url = streamUrl(this.cfg.coordinator, this.local, typeof args.port === "number" ? args.port : null, String(args.path));
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.cfg.token}` }, ...this.through() } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    return ws;
  }

  /** A lease this agent holds, by its job; nothing else on this Mac is reached. */
  held(jobId: unknown): Held & { id: string } {
    const id = safeJobId(jobId);
    const held = this.jobs.get(id);
    if (!held?.socket) throw new Error(`no lease ${id} on this Mac`);
    return { ...held, id };
  }

  /**
   * One connection to a lease for afk (AFK-681, AFK-695): dial afk's side
   * port with this Mac's token, connect to what `to` names of that lease, and
   * pass bytes both ways until either side closes. `to` is its companion (the
   * default), its web inspector, or its Appium: each resolved here, for a
   * lease this agent holds, so afk can never name a socket or a port itself.
   */
  async tunnel(args: MacTasks["tunnel"]["args"]): Promise<MacTasks["tunnel"]["result"]> {
    const lease = this.held(args.jobId);
    let target: Duplex;
    if (args.to === "inspector" && lease.user) {
      // Its socket is in the lease user's private home: reached through `lease-run`, as that user (AFK-1762).
      target = await inspectorAs(lease.user, lease.udid ?? "");
    } else {
      const socket =
        args.to === "inspector"
          ? connect(await inspectorSocket(lease.udid ?? ""))
          : args.to === "appium"
            ? lease.appium
              ? connect({ host: "127.0.0.1", port: lease.appium })
              : null
            : connect(lease.socket!);
      if (!socket) throw new Error(`lease ${lease.id} has no Appium: lease it with appium`);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      target = socket;
    }
    const ws = this.dial(args);
    // What the far end says before afk's side is up is held, not lost.
    const early: Buffer[] = [];
    target.on("data", (d: Buffer) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(d as Uint8Array<ArrayBuffer>);
      else early.push(d);
    });
    try {
      await opened(ws);
    } catch (e) {
      target.destroy();
      throw e;
    }
    for (const d of early.splice(0)) ws.send(d as Uint8Array<ArrayBuffer>);
    ws.onmessage = (m: MessageEvent) => {
      target.write(Buffer.from(m.data as ArrayBuffer));
    };
    const end = () => {
      target.destroy();
      try {
        ws.close();
      } catch {
        // Closed.
      }
    };
    ws.onclose = end;
    ws.onerror = end;
    target.on("close", end);
    target.on("error", end);
    return { tunnel: true };
  }

  /** This Mac's default Xcode's version: what a job or a device that names none is given (AFK-15312). */
  ownXcode(): string | null {
    return xcodeFor(this.xcodes, undefined)?.version ?? null;
  }

  /** The developer directory of the Xcode of a lease's iOS, since an iOS 27 device runs Xcode 27's libraries (AFK-15312). */
  private async developerOf(lease: Held): Promise<string> {
    const xcode = xcodeOfRuntime(this.xcodes, lease.runtime?.split(" ")[1] ?? null);
    return xcode ? path.join(xcode.path, "Contents", "Developer") : (await run("/usr/bin/xcode-select", ["-p"])).trim();
  }

  /**
   * Send afk one file of a job's (AFK-695): a build's app, a test's result
   * bundle, a build's or test's whole log (AFK-8995), or, for a lease, its
   * Xcode's lib_TestingInterop.dylib. Each is
   * found here from the job and what is asked for, never from a path afk
   * names. A directory goes as a gzipped tar, a file as it is; the socket
   * closing 1000 is the end of it, and any other close a failure.
   */
  async send(args: MacTasks["send"]["args"]): Promise<MacTasks["send"]["result"]> {
    const id = safeJobId(args.jobId);
    let file: string;
    if (args.what === "app") {
      file = keptApp(id) ?? "";
      if (!file) throw new Error(`build ${id} has no app on this Mac (kept two days)`);
    } else if (args.what === "xcresult") {
      file = resultBundle(id);
      if (!existsSync(file)) throw new Error(`test ${id} has no result bundle on this Mac (kept two days)`);
    } else if (args.what === "report") {
      file = keptReport(id);
      if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`job ${id} kept no report on this Mac (kept two days)`);
    } else if (args.what === "log") {
      file = path.join(this.work, "logs", `${id}.log`);
      if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`job ${id} has no log on this Mac (kept two days)`);
    } else if (args.what === "composed") {
      file = keptComposed(id);
      if (!existsSync(file) || !lstatSync(file).isDirectory()) throw new Error(`job ${id} kept no composed recording on this Mac (kept two days)`);
      // Sent as a recording's bundle, never a tar (AFK-3651): a file at a time, each said as what it is.
      const source = Readable.from(bundleOf(file));
      const ws = this.dial(args);
      await opened(ws);
      void pump(source, ws, null);
      return { sending: path.basename(file), tar: false };
    } else if (args.what === "testing-interop") {
      const developer = await this.developerOf(this.held(id));
      file = path.join(developer, "Platforms", "iPhoneSimulator.platform", "Developer", "usr", "lib", "lib_TestingInterop.dylib");
      if (!existsSync(file)) throw new Error(`this Mac's Xcode (${developer}) has no lib_TestingInterop.dylib`);
    } else {
      throw new Error(`there is no ${String(args.what)} to send`);
    }
    const dir = statSync(file).isDirectory();
    const ws = this.dial(args);
    await opened(ws);
    const child = dir ? spawn("/usr/bin/tar", ["-czf", "-", "-C", path.dirname(file), path.basename(file)], { stdio: ["ignore", "pipe", "pipe"] }) : null;
    const source = child ? child.stdout! : createReadStream(file);
    void pump(source, ws, child);
    return { sending: path.basename(file), tar: dir };
  }

  /**
   * Take an app afk sends, a gzipped tar of a `.app`, and install it on a
   * lease this agent holds (AFK-695): how a build reaches a simulator
   * whichever Mac built it. Answers once it is installed.
   */
  async receive(args: MacTasks["receive"]["args"]): Promise<MacTasks["receive"]["result"]> {
    // A till (AFK-645) is no lease this agent holds: afk names the paired device, which is checked here.
    const till = args.till ? await pairedTill(args.till) : null;
    const lease = till ? null : this.held(args.jobId);
    const owner = lease?.user && lease.set ? this.leaseUsers?.ownerOfSet(lease.set) : null;
    // Unpacked where only this agent can write; an app for a lease user is then moved into its staging directory, where it can read it (AFK-1005, AFK-2099).
    const into = path.join(WORK, "incoming", `${lease?.id ?? `till-${safeJobId(args.jobId)}`}-${process.pid}-${Date.now()}`);
    mkdirSync(into, { recursive: true });
    let staged: string | null = null;
    try {
      const tar = spawn("/usr/bin/tar", ["-xzf", "-", "-C", into], { stdio: ["pipe", "ignore", "pipe"] });
      let said = "";
      tar.stderr?.on("data", (d: Buffer) => (said += d.toString()));
      const untarred = new Promise<number>((resolve) => {
        tar.on("close", (c) => resolve(c ?? 1));
        tar.on("error", () => resolve(127));
      });
      const ws = this.dial(args);
      await opened(ws);
      const clean = await new Promise<boolean>((resolve) => {
        ws.onmessage = (m: MessageEvent) => {
          tar.stdin?.write(Buffer.from(m.data as ArrayBuffer));
        };
        ws.onclose = (e: CloseEvent) => resolve(e.code === 1000);
        ws.onerror = () => resolve(false);
      });
      tar.stdin?.end();
      const code = await untarred;
      if (!clean) throw new Error("the app did not arrive whole");
      if (code !== 0) throw new Error(`the app could not be unpacked: ${said.trim().slice(-300)}`);
      const app = readdirSync(into).find((f) => f.endsWith(".app"));
      if (!app) throw new Error("what arrived holds no .app");
      // Read while it is still this agent's alone.
      const bundleId = (await run("/usr/bin/defaults", ["read", path.join(into, app, "Info.plist"), "CFBundleIdentifier"]).catch(() => "")).trim();
      if (owner) staged = stageForLease(into, owner.staging);
      const from = path.join(staged ?? into, app);
      if (till) await devicectl(["device", "install", "app", "--device", till.identifier, from], 600_000);
      else await simctlAs(lease!.user, ["--set", lease!.set!, "install", lease!.udid!, from], 300_000);
      log(`installed ${app} on ${till ? `till ${till.name}` : `lease ${lease!.id}`}`);
      return { installed: app, bundleId: bundleId || null };
    } finally {
      if (staged) unstageForLease(staged, into);
      else rmSync(into, { recursive: true, force: true });
    }
  }

  /**
   * Record a lease's screen on this Mac (AFK-695), for a rehearsal on any
   * Mac: dial afk's side port, start `simctl io recordVideo` on the lease's
   * device, and say `started` in a text frame once it has, which is the
   * clip's t = 0. A `stop` frame from afk ends it and the file is sent back
   * on the same socket, closing 1000 when all of it went.
   *
   * afk going away first does not lose it (AFK-928): afk restarts for an
   * install or after a crash, and a rehearsal runs across that. The
   * recording goes on, held here by its id as a take, until afk is back and
   * asks for it again (`recording`, `fetchTake`), so the clip is whole; a
   * send that breaks off is kept the same way. Only afk closing it 4000, as
   * it does a recording nobody stopped in an hour, throws it away. What is
   * kept is bounded (`sweepTakes`): a take still recording with afk away
   * stops an hour after it began, a finished one is kept half an hour, and
   * the oldest go first past 4 GB.
   *
   * simctl writes the screen portrait whatever it shows, so the device's log
   * is read beside it for each turn of the screen (AFK-677, `watchTurns`), and
   * they go to afk as one `turns` text frame just before the file.
   */
  async record(args: MacTasks["record"]["args"]): Promise<MacTasks["record"]["result"]> {
    const lease = this.held(args.jobId);
    if (!lease.udid || !lease.set) throw new Error(`lease ${lease.id} has no device up yet`);
    const id = safeJobId(args.recording ?? String(args.path ?? "").split("/").at(-1));
    if (this.takes.has(id)) throw new Error(`recording ${id} is already on this Mac`);
    // simctl records a device once at a time, so a take still recording this
    // lease is one whose recorder went without a stop (AFK-956): this one
    // replaces it. Stopped, and waited for, so simctl does not refuse this
    // one; afk has thrown it away, or it is kept for afk to fetch, as ever.
    for (const old of [...this.takes.values()]) {
      if (old.leaseId !== lease.id || old.ended) continue;
      log(`recording ${old.id}: replaced by ${id}, a new recording of its lease`);
      old.stop();
      await Promise.race([old.finished, new Promise((r) => setTimeout(r, REPLACE_WAIT_MS))]);
      if (!old.ws) this.keepTake(old);
    }
    // A lease user records into its staging directory, where this agent reads it back by `openLeaseFile` (AFK-1005, AFK-2099).
    const owner = lease.user ? this.leaseUsers?.ownerOfSet(lease.set) : null;
    const dir = owner ? owner.staging : this.recordingsDir;
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${lease.id}-${process.pid}-${Date.now()}.mp4`);
    const ws = this.dial(args);
    await opened(ws);
    const recorders = (this.jobs.get(lease.id)!.recorders ??= new Map());
    const watch = watchTurns(lease.set, lease.udid, lease.user);
    recorders.set(watch.child, watch.stopWith);
    await watch.ready;
    const rec = simctlUntilStopped(lease.user, ["--set", lease.set, "io", lease.udid, "recordVideo", "--codec=h264", "--force", file]);
    const child = spawn(rec.file, rec.args, { stdio: ["ignore", "ignore", "pipe"] });
    recorders.set(child, rec.stopWith);
    const exited = new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? 1)));
    let said = "";
    let finish: (turns: ScreenTurn[] | null) => void = () => {};
    const take: Take = {
      id,
      leaseId: lease.id,
      file,
      ...(owner ? { uid: owner.uid } : {}),
      ws,
      stopping: false,
      sending: false,
      finished: new Promise((resolve) => (finish = resolve)),
      stop: () => {
        if (take.stopping) return;
        take.stopping = true;
        child.kill(rec.stopWith);
      },
      startedAt: Date.now(),
    };
    this.takes.set(id, take);
    this.sweepSoon();
    void exited.then(async () => {
      take.ended = true;
      recorders.delete(child);
      const turns = await watch.finish();
      recorders.delete(watch.child);
      if (!take.stopping && (take.ws || !existsSync(file))) {
        // It ended without being asked: the device went, or simctl failed.
        endSocket(take.ws, 4000, `the recording ended: ${said.trim().split("\n").at(-1) ?? "simctl exited"}`);
        this.dropTake(take);
        finish(null);
        return;
      }
      // Stopped, or it ended while afk was away, which keeps what it made.
      if (!take.ws) take.keptUntil = Date.now() + TAKE_KEPT_MS;
      finish(existsSync(file) ? turns : null);
    });
    child.stderr?.on("data", (d: Buffer) => {
      said += d.toString();
      if (/Recording started/.test(d.toString()) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ started: Date.now() }));
    });
    this.attach(take, ws, false);
    return { recording: true };
  }

  /**
   * afk's socket for a take: a `stop` frame from it stops the recording and
   * sends the file back, as does attaching with `send`. It closing before the
   * file has all gone leaves the take here for afk to fetch again, unless it
   * closed 4000, which is afk throwing it away.
   */
  attach(take: Take, ws: WebSocket, send: boolean): void {
    take.ws = ws;
    take.keptUntil = undefined;
    ws.onmessage = (m: MessageEvent) => {
      if (typeof m.data === "string" && /"stop"/.test(m.data) && !take.sending) void this.sendTake(take, ws);
    };
    ws.onclose = (e: CloseEvent) => {
      if (take.ws !== ws || take.sending) return;
      take.ws = null;
      if (e.code === 4000) {
        take.stop();
        void take.finished.then(() => this.dropTake(take));
        return;
      }
      log(`recording ${take.id}: afk's socket went (${e.code}); kept for afk to fetch again`);
      if (take.stopping) void take.finished.then(() => this.keepTake(take));
    };
    if (send) void this.sendTake(take, ws);
  }

  /** Stop a take, wait for its file, and send its turns and then the file on `ws`. */
  async sendTake(take: Take, ws: WebSocket): Promise<void> {
    take.sending = true;
    take.stop();
    const turns = await take.finished;
    if (turns === null) {
      endSocket(ws, 4000, "the recording made no file");
      this.dropTake(take);
      return;
    }
    let source: Readable;
    try {
      // A lease user's take is read only where it is still the file it wrote (AFK-2099).
      source = take.uid === undefined ? createReadStream(take.file) : createReadStream(take.file, { fd: openLeaseFile(take.file, take.uid) });
    } catch (e) {
      log(`recording ${take.id}: ${(e as Error).message}`);
      endSocket(ws, 4000, (e as Error).message);
      this.dropTake(take);
      return;
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ turns }));
    const sent = ws.readyState === WebSocket.OPEN && (await pump(source, ws, null));
    if (!sent) source.destroy();
    take.sending = false;
    if (sent) {
      this.dropTake(take);
      return;
    }
    // The send broke off, afk restarting mid-stop among the ways: kept to be fetched again.
    if (take.ws === ws) take.ws = null;
    log(`recording ${take.id}: its send broke off; kept for afk to fetch again`);
    this.keepTake(take);
  }

  /**
   * Hand a take afk lost to afk again (AFK-928): afk restarted while it
   * recorded, or while it sent the file. Dial the socket afk asked for and
   * stop and send it as a `stop` would, the take still recording or kept.
   */
  async fetchTake(args: MacTasks["recording"]["args"]): Promise<MacTasks["recording"]["result"]> {
    const id = safeJobId(args.recording);
    const take = this.takes.get(id);
    if (!take || take.leaseId !== safeJobId(args.jobId)) throw new Error(`no recording ${id} of lease ${String(args.jobId)} is kept on this Mac: one afk hasn't fetched is kept ${TAKE_KEPT_MS / 60_000} minutes after it ends`);
    if (take.sending) throw new Error(`recording ${id} is being sent already`);
    const old = take.ws;
    const ws = this.dial(args);
    await opened(ws);
    take.ws = ws;
    endSocket(old, 1001, "fetched again");
    this.attach(take, ws, true);
    return { recording: true, kept: !!take.stopping };
  }

  keepTake(take: Take): void {
    if (!this.takes.has(take.id) || take.ws) return;
    take.keptUntil = Date.now() + TAKE_KEPT_MS;
    this.sweepSoon();
  }

  dropTake(take: Take): void {
    this.takes.delete(take.id);
    rmSync(take.file, { force: true });
  }

  /**
   * Keep what afk has not fetched bounded (AFK-928): a take still recording
   * with afk away is stopped `RECORDING_MAX_MS` after it began, as afk would
   * have; one finished and not fetched in `TAKE_KEPT_MS` is deleted; and a
   * file under recordings that is no take's (left by an agent that exited)
   * goes once it is as old. Time alone bounds them, an hour's recording kept
   * half an hour, so no count of bytes drops one afk could still fetch
   * (AFK-8995).
   */
  sweepTakes(now = Date.now()): void {
    for (const take of this.takes.values()) {
      if (!take.ws && !take.stopping && now - take.startedAt > RECORDING_MAX_MS) {
        log(`recording ${take.id}: afk has not fetched it in an hour; stopping it`);
        take.stop();
        void take.finished.then(() => this.keepTake(take));
      }
      if (take.keptUntil !== undefined && !take.ws && now > take.keptUntil) {
        log(`recording ${take.id}: afk never fetched it; deleting it`);
        this.dropTake(take);
      }
    }
    const files = new Set([...this.takes.values()].map((t) => path.basename(t.file)));
    if (!existsSync(this.recordingsDir)) return;
    for (const name of readdirSync(this.recordingsDir)) {
      if (files.has(name)) continue;
      const at = path.join(this.recordingsDir, name);
      try {
        if (now - statSync(at).mtimeMs > TAKE_KEPT_MS) rmSync(at, { force: true });
      } catch {
        // Raced.
      }
    }
  }

  /** Sweep takes every minute while there are any. */
  sweepSoon(): void {
    if (this.sweeping) return;
    this.sweeping = setInterval(() => {
      this.sweepTakes();
      if (this.takes.size === 0) {
        clearInterval(this.sweeping!);
        this.sweeping = null;
      }
    }, 60_000);
    this.sweeping.unref?.();
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const j of [...this.jobs.values()]) await j.stop().catch(() => {});
    // No identity outlives its job, even one stopped by the agent quitting (AFK-645).
    for (const signing of [...openSignings.values()]) await signing.done().catch(() => {});
  }
}

/**
 * An archive exported for App Store Connect with the job's identity and
 * profiles, its .ipa in `work/export`, then validated with App Store
 * Connect's key, or uploaded (AFK-645). Its commands are `where`'s: the
 * place that made the archive with the identity in it, or this agent once
 * a VM's has gone (AFK-2503). The archive is gone when this returns, and
 * what altool said is judged by `checked` once the caller has kept the .ipa.
 */
export async function exportAndCheck(
  a: NonNullable<BuildSpec["archive"]>,
  archive: string,
  work: string,
  signing: Signing,
  where: Pick<BuildPlace, "run" | "remove" | "home">,
): Promise<{ out: Record<string, unknown>; ipa: string; said: string }> {
  if (!signing.teamId) throw new Error("the signing material has no profile naming its team");
  const sh = (argv: string[], input?: string, more: Record<string, string> = {}, timeout?: number) => where.run(argv, { cwd: where.home, input, more, timeout });
  const profiles = Object.fromEntries(signing.profiles.filter((p) => p.bundleId).map((p) => [p.bundleId!, p.uuid]));
  const options = path.join(work, "ExportOptions.plist");
  await sh(["/bin/sh", "-c", 'cat > "$1"', "sh", options], exportOptionsPlist({ teamId: signing.teamId, identity: signing.identity, profiles }));
  const exported = path.join(work, "export");
  await where.run(["/usr/bin/xcrun", "xcodebuild", "-exportArchive", "-archivePath", archive, "-exportOptionsPlist", options, "-exportPath", exported], { label: "xcodebuild -exportArchive" });
  const ipa = (await sh(["/bin/ls", exported]).catch(() => "")).split("\n").find((f) => f.endsWith(".ipa"));
  if (!ipa) throw new Error("the export made no .ipa");
  const props = path.join(archive, "Info.plist");
  const read = async (key: string) => (await sh(["/usr/bin/plutil", "-extract", key, "raw", "-o", "-", props]).catch(() => "")).trim() || null;
  const out: Record<string, unknown> = {
    ipa,
    bundleId: await read("ApplicationProperties.CFBundleIdentifier"),
    version: await read("ApplicationProperties.CFBundleShortVersionString"),
    buildNumber: a.buildNumber,
  };
  await where.remove(archive);
  if (!signing.keysDir || !signing.asc) throw new Error("the signing material has no App Store Connect key to validate or upload with");
  const verb = a.upload ? "--upload-app" : "--validate-app";
  let said = "";
  try {
    said = await sh(
      ["/usr/bin/xcrun", "altool", verb, "-f", path.join(exported, ipa), "-t", "ios", "--apiKey", signing.asc.keyId, "--apiIssuer", signing.asc.issuerId, "--output-format", "json"],
      undefined,
      { API_PRIVATE_KEYS_DIR: signing.keysDir },
      1_800_000,
    );
  } catch (e) {
    said = (e as Error).message;
  }
  return { out, ipa, said };
}

/** What `exportAndCheck` made, as the job's result: App Store Connect's refusal fails it. */
export function checked(exported: { out: Record<string, unknown>; said: string }, a: NonNullable<BuildSpec["archive"]>): Record<string, unknown> {
  const outcome = altoolOutcome(exported.said);
  if (!outcome.ok) throw new Error(`App Store Connect refused it (${a.upload ? "upload" : "validation"}): ${outcome.said}`);
  return { ...exported.out, [a.upload ? "uploaded" : "validated"]: true, said: outcome.said };
}

/**
 * The app in an archive a VM made (AFK-2503), where its Info.plist's
 * ApplicationPath says, read as data: one `Applications/<name>.app` under
 * Products, a real folder, never a path of the VM's choosing beyond that.
 */
export async function archivedApp(archive: string): Promise<string> {
  const info = path.join(archive, "Info.plist");
  if (!existsSync(info) || !lstatSync(info).isFile()) throw new Error("the VM's archive has no Info.plist");
  const said = (await run("/usr/bin/plutil", ["-extract", "ApplicationProperties.ApplicationPath", "raw", "-o", "-", info]).catch(() => "")).trim();
  const m = /^Applications\/([^/]+\.app)$/.exec(said);
  if (!m || m[1] === ".app" || m[1] === "..app") throw new Error(`the VM's archive names its app as ${JSON.stringify(said.slice(0, 120))}, not Applications/<name>.app`);
  const app = path.join(archive, "Products", "Applications", m[1]);
  if (!existsSync(app) || !lstatSync(app).isDirectory()) throw new Error(`the VM's archive holds no ${m[1]}`);
  return app;
}

/**
 * Where a VM's archive is exported once the VM has gone (AFK-2503): as this
 * agent, in the job's own `builds/<job>/work`, with the job's keychain on
 * its search list. A labelled command's output is the job's log.
 */
export class HostExport {
  readonly home: string;
  private readonly env: BuildEnv;
  private readonly line: JobLine;
  private child: ChildProcess | null = null;

  constructor(home: string, env: BuildEnv, line: JobLine) {
    this.home = home;
    this.env = env;
    this.line = line;
  }

  async run(argv: string[], o: PlaceRun = {}): Promise<string> {
    const [file, ...args] = argv;
    const cwd = o.cwd ?? this.home;
    const env = { ...this.env, ...o.more };
    if (this.line.stopped()) throw new Error("stopped");
    if (!o.label) return runIn(null, file, args, { cwd, env, input: o.input, timeout: o.timeout });
    const say = this.line.say;
    say(`\n▸ ${o.label}\n`);
    const code = await new Promise<number>((resolve) => {
      const child = (this.child = spawnIn(null, file, args, { cwd, env, input: o.input }));
      child.stdout?.on("data", (d: Buffer) => say(d.toString()));
      child.stderr?.on("data", (d: Buffer) => say(d.toString()));
      child.on("close", (c) => resolve(c ?? 1));
      child.on("error", (e) => {
        say(`${e.message}\n`);
        resolve(127);
      });
    });
    this.child = null;
    if (this.line.stopped()) throw new Error("stopped");
    if (code !== 0) throw new Error(`${o.label} exited ${code}`);
    return "";
  }

  async remove(at: string): Promise<void> {
    await removeTree(at);
  }

  stop(): void {
    if (!this.child?.pid) return;
    try {
      process.kill(-this.child.pid, "SIGTERM");
    } catch {
      // Gone.
    }
  }
}

// ── Where a build runs (AFK-2551) ───────────────────────────────────────────
//
// A build or test is one pipeline (`Agent.runBuild`) over a place: as this
// agent (afk's own Mac, a personal Mac), as its repo's build user on a Mac
// with the root helper (AFK-2409), or in a throwaway VM on a VM host
// (AFK-1682). A place says only how a command runs in it, where its checkout
// and DerivedData are, how it reaches the job's forwards, and how a tree it
// made comes out, which always ends in the one bring-out rule (`keptOnly`).

/** What a place's commands share with their job: its log, and whether it was stopped. */
export interface JobLine {
  say: (s: string) => void;
  stopped: () => boolean;
}

/** How a command runs in a place: a labelled step's output is the log's and its exit fails the job; an unlabelled one's stdout is what it answers. */
export interface PlaceRun {
  label?: string;
  cwd?: string;
  more?: Record<string, string>;
  input?: string;
  timeout?: number;
}

export interface BuildPlace {
  /** Its checkout and DerivedData, and where a command may run before the checkout is there, as the place sees them. */
  readonly src: string;
  readonly derived: string;
  readonly home: string;
  /** The Xcode its xcodebuild is, once open. */
  readonly xcode: string | null;
  /** What every command is told, besides what it names: the signing material's files join it. */
  readonly env: BuildEnv;
  /** Builds unsigned, and is signed on the host once it has gone, rather than holding the job's identity while it runs. */
  readonly signsAfter: boolean;
  /** What its result adds, once checked out (a VM's image). */
  readonly said: Record<string, unknown>;
  /** What the job's done line adds. */
  readonly doneWhere: string;
  /** Take what it runs in: its slot, its build user (held from the claim), or its image. */
  open(job: MacRunJob, held: Held, line: JobLine): Promise<void>;
  /** The fetched commit, checked out in it. */
  checkOut(commit: { bare: string; sha: string }): Promise<void>;
  run(argv: string[], o?: PlaceRun): Promise<string>;
  isDir(at: string): Promise<boolean>;
  remove(at: string): Promise<void>;
  /** Where a job's own files are made in it: a test's result bundle, an archive's work. */
  scratch(kind: "results" | "archive" | "sims", jobId: string): string;
  /** afk's idb companion, and its Appium where asked, as a journey run starts them in it (AFK-1858), and what a recording is composed with (AFK-3651). */
  journeyTools(appium: boolean, record?: boolean): Promise<JourneyTools>;
  /** afk's kit for a recording (AFK-1864), put where the place's user reads it, and its directory there. */
  putKit(jobId: string, files: [string, string][]): Promise<string>;
  /** A landing's changed paths (AFK-3257), written outside its checkout where the place's user reads them, and the file's path as the place sees it. */
  putChangedPaths(jobId: string, text: string): Promise<string>;
  /** A tree it made, brought out into this agent's `into` by the bring-out rule. */
  bringOut(dir: string, name: string, into: string, kind?: "dir" | "file"): Promise<string>;
  /** The address the job's forwards listen on for it, and what it may reach of them. */
  forwardHost(): string;
  fence(ports: number[], open: boolean): Promise<void>;
  /** The job's identity, opened where its commands sign. */
  openSigning(jobId: string, m: SigningMaterial): Promise<Signing>;
  /**
   * What the job holds of this Mac's memory now, in KiB (AFK-9846): as a
   * build user, every process of that user; as this agent, the command
   * running and what it started; in a VM, the guest's own use. Null where
   * nothing could be read.
   */
  memoryNow(): Promise<number | null>;
  /** What the job costs this Mac whatever it reads, in MiB: a VM's memory size, since afk sets no balloon and the host keeps what the guest touched; null on the host. */
  readonly sizeMib: number | null;
  /** Stop the command running in it. */
  stop(): void;
  /** Gone, where it goes with its job: a VM is deleted. Again is nothing. */
  end(): Promise<void>;
  /** After the job, before its slot is freed: what it holds kept to its budget. */
  release(): void;
}

/** A place on this Mac's own disk, as this agent or as a build user: its commands are spawned here. */
abstract class HostPlace implements BuildPlace {
  readonly agent: Agent;
  src = "";
  derived = "";
  home = "";
  xcode: string | null = null;
  env: BuildEnv = {};
  readonly signsAfter = false;
  readonly said: Record<string, unknown> = {};
  readonly doneWhere = "";
  readonly sizeMib = null;
  protected job: MacRunJob | null = null;
  protected line: JobLine = { say: () => {}, stopped: () => false };
  protected shell: BuildShell | null = null;
  private child: ChildProcess | null = null;

  constructor(agent: Agent) {
    this.agent = agent;
  }

  protected get spec(): BuildSpec {
    return this.job!.spec as unknown as BuildSpec;
  }

  /** Who its commands run as: null for this agent. */
  protected abstract get as(): string | null;

  /** The uid its commands run as, whose every process is the job's: null for this agent. */
  protected get uid(): number | null {
    return null;
  }

  async memoryNow(): Promise<number | null> {
    const uid = this.uid;
    if (uid !== null) return uidMemory(await this.agent.procs(), uid);
    const pid = this.child?.pid;
    return pid ? treeMemory(await this.agent.procs(), [pid]) : null;
  }
  abstract open(job: MacRunJob, held: Held, line: JobLine): Promise<void>;
  abstract checkOut(commit: { bare: string; sha: string }): Promise<void>;
  abstract scratch(kind: "results" | "archive" | "sims", jobId: string): string;
  abstract journeyTools(appium: boolean, record?: boolean): Promise<JourneyTools>;
  abstract putKit(jobId: string, files: [string, string][]): Promise<string>;
  abstract putChangedPaths(jobId: string, text: string): Promise<string>;
  abstract isDir(at: string): Promise<boolean>;
  abstract remove(at: string): Promise<void>;
  abstract bringOut(dir: string, name: string, into: string, kind?: "dir" | "file"): Promise<string>;
  abstract fence(ports: number[], open: boolean): Promise<void>;
  abstract openSigning(jobId: string, m: SigningMaterial): Promise<Signing>;
  abstract release(): void;

  protected take(job: MacRunJob, held: Held, line: JobLine, user: LeaseUser | null): void {
    this.job = job;
    this.line = line;
    const xcode = xcodeFor(this.agent.xcodes, job.needs?.xcode);
    this.xcode = xcode?.version ?? null;
    const developer: Record<string, string> = xcode ? { DEVELOPER_DIR: path.join(xcode.path, "Contents", "Developer") } : {};
    this.shell = buildShell(user, held.slot, this.spec.repo, this.agent.work);
    this.src = this.shell.checkout;
    this.derived = this.shell.derived;
    this.home = user ? user.home : this.shell.slotDir;
    // As the build user, only what the build needs: nothing of this agent's environment, its home or token file's path among it.
    this.env = user ? { CI: "1", ...developer } : { ...process.env, CI: "1", ...developer };
  }

  async run(argv: string[], o: PlaceRun = {}): Promise<string> {
    const [file, ...args] = argv;
    const cwd = o.cwd ?? this.src;
    const env = { ...this.env, ...o.more };
    if (this.line.stopped()) throw new Error("stopped");
    if (!o.label) return runIn(this.as, file, args, { cwd, env, input: o.input, timeout: o.timeout });
    const say = this.line.say;
    say(`\n▸ ${o.label}\n`);
    const code = await new Promise<number>((resolve) => {
      const child = (this.child = spawnIn(this.as, file, args, { cwd, env, input: o.input }));
      child.stdout?.on("data", (d: Buffer) => say(d.toString()));
      child.stderr?.on("data", (d: Buffer) => say(d.toString()));
      child.on("close", (c) => resolve(c ?? 1));
      child.on("error", (e) => {
        say(`${e.message}\n`);
        resolve(127);
      });
    });
    this.child = null;
    if (this.line.stopped()) throw new Error("stopped");
    if (code !== 0) throw new Error(`${o.label} exited ${code}`);
    return "";
  }

  forwardHost(): string {
    return "127.0.0.1";
  }

  stop(): void {
    if (!this.child?.pid) return;
    try {
      process.kill(-this.child.pid, "SIGTERM");
    } catch {
      // Gone.
    }
  }

  async end(): Promise<void> {}
}

/** As this agent, where the Mac has no root helper: its slots in `$AFK_HOME/mac/slots`. */
export class AgentPlace extends HostPlace {
  protected get as(): null {
    return null;
  }

  async open(job: MacRunJob, held: Held, line: JobLine): Promise<void> {
    this.take(job, held, line, null);
    // The slot's last hold settles first, so it never deletes this build's checkout under it (AFK-2551).
    await this.agent.slotHolds.get(this.shell!.slotDir);
    markUsed(this.shell!.slotDir, this.spec.repo);
  }

  checkOut(commit: { bare: string; sha: string }): Promise<void> {
    return this.agent.checkout(this.spec, commit, this.shell!.slotDir, this.line.say);
  }

  scratch(kind: "results" | "archive" | "sims", jobId: string): string {
    if (kind === "sims") return path.join(WORK, "journeys", safeJobId(jobId));
    return kind === "results" ? path.dirname(resultBundle(jobId)) : path.join(WORK, "builds", jobId);
  }

  async journeyTools(appium: boolean, record = false): Promise<JourneyTools> {
    const companion = (await ensureIdbTools()).companion;
    const compose = record ? await ensureComposeTools() : null;
    if (!appium) return { companion, node: process.execPath, appium: null, compose };
    const a = await ensureAppium();
    return { companion, node: process.execPath, appium: { node: process.execPath, ...a }, compose };
  }

  async putKit(jobId: string, files: [string, string][]): Promise<string> {
    const dir = path.join(WORK, "journeys", `${safeJobId(jobId)}-kit`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of files) writeFileSync(path.join(dir, name), text, { mode: 0o644 });
    return dir;
  }

  async putChangedPaths(jobId: string, text: string): Promise<string> {
    const file = path.join(WORK, "journeys", `${safeJobId(jobId)}-changed-paths`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, { mode: 0o644 });
    return file;
  }

  async isDir(at: string): Promise<boolean> {
    return existsSync(at) && statSync(at).isDirectory();
  }

  remove(at: string): Promise<void> {
    return removeTree(at);
  }

  async bringOut(dir: string, name: string, into: string, kind: "dir" | "file" = "dir"): Promise<string> {
    outName(name);
    const at = path.join(into, name);
    if (path.join(dir, name) !== at) {
      mkdirSync(into, { recursive: true });
      await run("/bin/cp", ["-cR", path.join(dir, name), at]).catch(() => run("/bin/cp", ["-R", path.join(dir, name), at]));
    }
    return keptOnly(at, kind, "the build");
  }

  async fence(): Promise<void> {}

  openSigning(jobId: string, m: SigningMaterial): Promise<Signing> {
    return openSigning(jobId, m, this.line.say);
  }

  release(): void {
    const shell = this.shell;
    if (!this.job || !shell) return;
    const repo = this.spec.repo;
    markUsed(shell.slotDir, repo);
    const holds = this.agent.slotHolds;
    const hold: Promise<void> = holdSlot(shell.slotDir, `${repo.slug}-${repo.name}`)
      .then(
        () => {},
        (e: Error) => log(`holding ${shell.slotDir} to its size:`, e.message),
      )
      .finally(() => {
        if (holds.get(shell.slotDir) === hold) holds.delete(shell.slotDir);
      });
    holds.set(shell.slotDir, hold);
  }
}

/** As the repo's build user (AFK-2409), on a Mac with the root helper: its slots in its own home. */
export class UserPlace extends HostPlace {
  readonly users: LeaseUsers;
  user: LeaseUserHeld | null = null;

  constructor(agent: Agent, users: LeaseUsers) {
    super(agent);
    this.users = users;
  }

  protected get as(): string | null {
    return this.user?.name ?? null;
  }

  protected get uid(): number | null {
    return this.user?.uid ?? null;
  }

  private get repoKey(): string {
    return `${this.spec.repo.slug}/${this.spec.repo.name}`;
  }

  async open(job: MacRunJob, held: Held, line: JobLine): Promise<void> {
    this.job = job;
    // Held from its claim, on the users' taking chain, so no `holdBuilds` reads the user idle meanwhile (AFK-2551).
    const user = await this.users.forRepo(this.repoKey, (u) => (held.user = u.name));
    this.user = user;
    this.take(job, held, line, user);
    line.say(`▸ as ${user.name}, ${this.repoKey}'s build user\n`);
  }

  checkOut(commit: { bare: string; sha: string }): Promise<void> {
    return this.agent.checkoutAs(this.user!, this.shell!, this.spec, commit, this.env, this.line.say);
  }

  scratch(kind: "results" | "archive" | "sims", jobId: string): string {
    if (kind === "sims") return path.join(this.shell!.slotDir, "sims");
    return kind === "results" ? path.join(this.shell!.slotDir, "results") : path.join(this.shell!.slotDir, "archive", safeJobId(jobId));
  }

  /** The root-owned copies setup-mac-host.sh put in /opt/afk, which a build user can run as a lease user can. */
  async journeyTools(appium: boolean, record = false): Promise<JourneyTools> {
    const companion = leaseTools().companion;
    return { companion, node: process.execPath, appium: appium ? { node: process.execPath, ...leaseAppium() } : null, compose: record ? leaseComposeTools() : null };
  }

  /** Written by the build user itself into its slot, so it reads them as its own. */
  async putKit(_jobId: string, files: [string, string][]): Promise<string> {
    const dir = path.join(this.shell!.slotDir, "sims-kit");
    await runIn(this.as, "/bin/rm", ["-rf", "--", dir], { cwd: this.home, env: this.env });
    await runIn(this.as, "/bin/mkdir", ["-p", dir], { cwd: this.home, env: this.env });
    for (const [name, text] of files) await runIn(this.as, "/bin/sh", ["-c", 'cat > "$1"', "sh", path.join(dir, name)], { cwd: this.home, env: this.env, input: text });
    return dir;
  }

  /** Written by the build user itself into its slot, beside the checkout, so it reads them as its own. */
  async putChangedPaths(_jobId: string, text: string): Promise<string> {
    const file = path.join(this.shell!.slotDir, "changed-paths");
    await runIn(this.as, "/bin/sh", ["-c", 'cat > "$1"', "sh", file], { cwd: this.home, env: this.env, input: text });
    return file;
  }

  isDir(at: string): Promise<boolean> {
    return runIn(this.as, "/bin/test", ["-d", at], { cwd: this.home, env: this.env }).then(
      () => true,
      () => false,
    );
  }

  async remove(at: string): Promise<void> {
    await runIn(this.as, "/bin/rm", ["-rf", "--", at], { cwd: this.home, env: this.env });
  }

  bringOut(dir: string, name: string, into: string, kind: "dir" | "file" = "dir"): Promise<string> {
    return copyOut(this.user!.name, dir, name, into, this.home, this.env, kind);
  }

  async fence(ports: number[], open: boolean): Promise<void> {
    if (this.user) await this.users.buildPorts(this.repoKey, ports, open);
  }

  openSigning(jobId: string, m: SigningMaterial): Promise<Signing> {
    return openSigningAs(this.user!, jobId, m, this.line.say);
  }

  release(): void {
    if (!this.job) return;
    void this.agent.holdBuilds(this.repoKey).catch((e: Error) => log("holding the build users to their budget:", e.message));
  }
}

/**
 * In a throwaway VM (AFK-1682): cloned from the golden image with its Xcode,
 * booted with the commit on a read-only mount, every command run inside, a
 * tree brought out as a tar on its writable mount, and the VM deleted
 * whatever happened. It builds unsigned, and is signed on the host after it
 * has gone. It reaches nothing of this Mac's but its own forward listeners
 * on the bridge (the helper's VM anchor).
 */
/** The service a Do's environment's door is reached as through its job's forward (AFK-1683): `ENV_DOOR_SERVICE` in `env-agent.ts`. */
export const ENV_DOOR_SERVICE = "environment";

/** A Do's environment's machines door, as it names itself: its host, a cluster's name, and its port. */
export function envDoorOf(door: unknown): { host: string; port: number } {
  let u: URL;
  try {
    u = new URL(String(door));
  } catch {
    throw new Error("the hub named no door for this environment");
  }
  if (u.protocol !== "https:" || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.svc$/.test(u.hostname)) throw new Error(`${u.host} is not an environment's machines door`);
  return { host: u.hostname, port: Number(u.port || 443) };
}

/** The new Mac a join code the hub minted for an environment names (`afkenvmac1.<host>.<mac id>.<expiry>.<signature>`), which its certificate request must. */
export function envJoinMac(code: string): string {
  const m = /^afkenvmac1\.[a-z0-9.-]+\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.\d+\.[0-9a-f]+$/.exec(code);
  if (!m) throw new Error("the hub's join code for this environment is not one");
  return m[1];
}

/**
 * What runs in a Do's environment's VM (AFK-1683), as its throwaway user,
 * told only what `envAgent` passes on stdin: the door's name maps to this
 * Mac's side of the bridge, where the job's forward listens; the door's CA is
 * all curl, git and node trust it by; the code is traded with a certificate
 * request (`setup-mac.sh`'s trade, with the Mac's id from the code); and the
 * agent the environment serves runs with a token file and that certificate,
 * fetched again whenever it exits, as it does to update. Nothing of it
 * outlives the VM.
 */
export const ENV_AGENT_SCRIPT = String.raw`set -euo pipefail
d="$HOME/afk-env-agent"; home="$d/home"; door="$home/mac-agent/door"
mkdir -p "$door"; chmod 700 "$d" "$door"
echo "$AFK_ENV_DOOR_IP $AFK_ENV_DOOR_HOST" | sudo -n tee -a /etc/hosts >/dev/null
url="https://$AFK_ENV_DOOR_HOST:$AFK_ENV_DOOR_PORT"
printf '%s
' "$AFK_ENV_DOOR_CA" >"$d/ca.pem"
export no_proxy="$AFK_ENV_DOOR_HOST,$(printenv no_proxy || true)" NO_PROXY="$AFK_ENV_DOOR_HOST,$(printenv NO_PROXY || true)"
c() { curl -fsS --noproxy "$AFK_ENV_DOOR_HOST" --resolve "$AFK_ENV_DOOR_HOST:$AFK_ENV_DOOR_PORT:$AFK_ENV_DOOR_IP" --cacert "$d/ca.pem" "$@"; }
( umask 077
  /usr/bin/openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes     -keyout "$d/key.pem" -subj "/CN=afk-mac:$AFK_ENV_MAC" -out "$d/req.csr" 2>/dev/null )
answer=$(/usr/bin/python3 -c 'import json,os,sys; print(json.dumps({"code": os.environ["AFK_ENV_CODE"], "csr": open(sys.argv[1]).read()}))' "$d/req.csr"   | c -X POST -H 'content-type: application/json' --data-binary @- "$url/api/macs/agent/join")
unset AFK_ENV_CODE
( umask 077
  /usr/bin/python3 -c 'import json,sys; a=json.load(sys.stdin); open(sys.argv[1],"w").write(a["token"]); sys.stdout.write(a["certificate"])' "$d/token" <<<"$answer"     | cat "$d/key.pem" - >"$door/identity.pem" )
rm -f "$d/key.pem" "$d/req.csr"; unset answer
echo "joined $url as afk-mac:$AFK_ENV_MAC"
export AFK_HOME="$home" AFK_COORDINATOR_URL="$url" AFK_MAC_TOKEN_FILE="$d/token" AFK_MAC_ROLES="$AFK_ENV_ROLES"
export NODE_EXTRA_CA_CERTS="$d/ca.pem" GIT_SSL_CAINFO="$d/ca.pem"
while :; do
  printf 'Authorization: Bearer %s
' "$(cat "$d/token")"     | c -H @- --cert "$door/identity.pem" --key "$door/identity.pem" "$url/api/macs/agent-source" -o "$d/agent.mts.next"
  mv "$d/agent.mts.next" "$d/agent.mts"
  echo "running the agent $url serves ($(shasum -a 256 "$d/agent.mts" | cut -c1-12))"
  node "$d/agent.mts" || sleep 5
done
`;

/** What ends each `vm_stat` a VM's memory watch prints. */
const VM_STAT_END = "--afk-vm-stat--";

export class VmPlace implements BuildPlace {
  readonly agent: Agent;
  readonly src = VM_SRC;
  readonly derived = VM_DERIVED;
  readonly home = VM_HOME;
  xcode: string | null = null;
  readonly env: BuildEnv = { HOME: VM_HOME, PATH: VM_PATH, LANG: "en_US.UTF-8", CI: "1" };
  readonly signsAfter = true;
  readonly said: Record<string, unknown> = {};
  readonly doneWhere = ", in a VM that is gone";
  private job: MacRunJob | null = null;
  private line: JobLine = { say: () => {}, stopped: () => false };
  private image: VmImage | null = null;
  private vm: VmJob | null = null;
  private ip: string | null = null;
  private exec: { close: () => void } | null = null;
  private outs = 0;
  /** Whether a recording's kit is on its read-only mount (AFK-1864). */
  private kitIn = false;
  private composeIn = false;
  /** Whether its landing's changed paths are on its read-only mount (AFK-3257). */
  private changedIn = false;
  /**
   * The trees this agent copied onto its read-only mount (a journey's
   * companion, a recording's kit and compose tools). They are afk-agent's, with
   * their source's modes, so the runner, as afk-console, can't empty them: this
   * agent removes them itself before the runner deletes the VM's directories.
   */
  private copiedIn: string[] = [];
  /** Its way out (AFK-2502): the proxy on its bridge, which its list goes to with its run. */
  private egress: { allow: string[]; refuse: string[] } | null = null;
  private proxy: { host: string; port: number } | null = null;
  /** What its proxy let through and refused, held in the result as it grows. */
  private readonly reached: { reached: Record<string, number>; refused: Record<string, number> } = { reached: {}, refused: {} };
  /** Its memory size, read in the guest once it is up (AFK-9846). */
  sizeMib: number | null = null;
  /** The guest's own use as it last read, in KiB, and the command reading it each second. */
  private guestKib: number | null = null;
  private guestWatch: { close: () => void } | null = null;

  constructor(agent: Agent) {
    this.agent = agent;
  }

  async open(job: MacRunJob, _held: Held, line: JobLine): Promise<void> {
    this.job = job;
    this.line = line;
    const a = this.agent;
    // A runner that came up since the last hello is used at once.
    if (a.vm?.problem) await a.refreshVms();
    if (a.vm?.problem) throw new Error(`this Mac builds in VMs, but ${a.vm.problem}`);
    this.image = imageFor(a.vm?.images ?? [], job.needs?.xcode, a.ownXcode());
    if (!this.image) throw new Error(`no VM image here has Xcode ${job.needs?.xcode ?? "at all"}: ${(a.vm?.images ?? []).map((i) => i.name).join(", ") || "none"}`);
    this.xcode = this.image.xcode;
    // Its way out is its proxy alone, with the list the hub sent for its product (AFK-2502).
    const spec = job.spec as unknown as BuildSpec;
    if (!spec.egress) throw new Error("the hub sent no egress list for this job, so it can't run in a VM");
    this.egress = { allow: spec.egress.allow, refuse: withOwnHosts(spec.egress.refuse, a.cfg.coordinator) };
  }

  /**
   * Its VM cloned and booted, out through its proxy alone, with nothing of a
   * repo's in it but what `fill` puts on its read-only mount first: a build's
   * commit, or for a Do's environment's agent (AFK-1683) nothing.
   */
  async boot(fill?: (vm: VmJob) => Promise<void>): Promise<void> {
    const job = this.job!;
    const image = this.image!;
    const say = this.line.say;
    const started = Date.now();
    say(`▸ a VM from ${image.name}\n`);
    this.vm = (await askVm({ verb: "clone", job: job.id, image: image.name }).answer) as VmJob;
    if (fill) await fill(this.vm);
    const { ip, proxy } = (await askVm({ verb: "run", job: job.id, egress: this.egress! }).answer) as { ip: string; proxy: { host: string; port: number } };
    this.ip = ip;
    this.proxy = proxy;
    const booted = Math.round((Date.now() - started) / 1000);
    say(`  up at ${ip} (${booted}s), out through ${proxy.host}:${proxy.port} by name\n`);
    this.said.vm = { image: image.name, xcode: image.xcode, bootSeconds: booted };
    this.said.egress = this.reached;
    Object.assign(this.env, vmProxyEnv(proxy));
    await this.fence([], true);
    await this.run(["/bin/bash", "-c", systemProxyScript(proxy)], { cwd: VM_HOME }).catch((e: Error) => say(`  its system proxy wasn't set, so URLSession reaches nothing: ${e.message}\n`));
    await this.watchGuest().catch((e: Error) => say(`  its memory wasn't read: ${e.message}\n`));
  }

  /**
   * Its memory (AFK-9846): its size, which is what the host pays, since afk
   * sets no balloon and the host keeps every page the guest has touched, its
   * file cache's included; and the guest's own use, read each second by one
   * command left running in it, which closes with the VM.
   */
  private async watchGuest(): Promise<void> {
    const bytes = Number((await this.run(["/usr/sbin/sysctl", "-n", "hw.memsize"], { cwd: VM_HOME })).trim());
    if (Number.isFinite(bytes) && bytes > 0) this.sizeMib = Math.round(bytes / 2 ** 20);
    let buf = "";
    const req = askVm({ verb: "exec", job: this.job!.id, argv: ["/bin/sh", "-c", `while :; do /usr/bin/vm_stat; echo ${VM_STAT_END}; sleep 1; done`], cwd: VM_HOME, env: {} }, (out, stream) => {
      if (stream !== "out") return;
      buf += out;
      for (let at = buf.indexOf(VM_STAT_END); at >= 0; at = buf.indexOf(VM_STAT_END)) {
        const kib = vmStatInUse(buf.slice(0, at));
        if (kib !== null) this.guestKib = kib;
        buf = buf.slice(at + VM_STAT_END.length);
      }
      if (buf.length > 64_000) buf = "";
    });
    req.answer.catch(() => {});
    this.guestWatch = req;
  }

  async memoryNow(): Promise<number | null> {
    return this.guestKib;
  }

  async checkOut({ bare, sha }: { bare: string; sha: string }): Promise<void> {
    const say = this.line.say;
    // The commit goes in as a bundle on the VM's read-only mount: nothing else of this agent's is there.
    const ref = `refs/afk/handover-${randomBytes(6).toString("hex")}`;
    await this.boot(async (vm) => {
      await run("git", ["-C", bare, "update-ref", ref, sha]);
      try {
        await run("git", ["-C", bare, "bundle", "create", path.join(vm.in, "src.bundle"), ref], { timeout: 600_000 });
      } finally {
        await run("git", ["-C", bare, "update-ref", "-d", ref]).catch(() => "");
      }
      chmodSync(path.join(vm.in, "src.bundle"), 0o644);
      // A journey's companion goes in beside it, from the host's pinned copy (AFK-1858).
      const spec = this.job!.spec as unknown as BuildSpec;
      if (spec.journey) {
        const dir = journeyCompanionDir();
        if (!existsSync(path.join(dir, "idb_companion"))) await ensureIdbTools();
        const at = path.join(vm.in, path.basename(dir));
        this.copiedIn.push(at);
        await run("/bin/cp", ["-R", dir, at]);
      }
      // Its landing's changed paths (AFK-3257), outside the checkout, read-only to the VM.
      const changed = changedPathsText(spec.changedPaths);
      if (changed !== null) {
        const file = path.join(vm.in, VM_CHANGED);
        this.copiedIn.push(file);
        writeFileSync(file, changed, { mode: 0o644 });
        this.changedIn = true;
      }
      // A recording's kit too (AFK-1864), afk's files alone, read-only to the VM, and what composes its clip there (AFK-3651).
      if (spec.journey?.record) {
        const kit = path.join(vm.in, VM_KIT);
        this.copiedIn.push(kit, path.join(vm.in, VM_FFMPEG), path.join(vm.in, VM_SHARP));
        mkdirSync(kit, { recursive: true });
        for (const [name, text] of kitFiles(spec.kit)) writeFileSync(path.join(kit, name), text, { mode: 0o644 });
        this.kitIn = true;
        const tools = await composeToolsOnHost();
        await copyTree(tools.ffmpeg, path.join(vm.in, VM_FFMPEG));
        await copyTree(tools.sharp, path.join(vm.in, VM_SHARP));
        this.composeIn = true;
      }
    });
    say(`▸ checkout\n`);
    await this.run(
      ["/bin/sh", "-c", 'set -e; mkdir -p "$1"; cd "$1"; git init -q; git fetch -q "$2" "$3:$3"; git checkout -q --detach "$4"', "sh", VM_SRC, path.posix.join(VM_IN, "src.bundle"), ref, sha],
      { cwd: VM_HOME },
    );
    say(`  at ${sha}\n`);
  }

  async run(argv: string[], o: PlaceRun = {}): Promise<string> {
    if (this.line.stopped()) throw new Error("stopped");
    const label = o.label ?? null;
    if (label) this.line.say(`\n▸ ${label}\n`);
    let stdout = "";
    let stderr = "";
    const req = askVm({ verb: "exec", job: this.job!.id, argv, cwd: o.cwd ?? VM_SRC, env: { ...(this.env as Record<string, string>), ...o.more } }, (s, stream) => {
      // A labelled step's output is the log's; an unlabelled one's stdout is what it answers, its stderr why it failed.
      if (label) this.line.say(s);
      if (stream === "out") stdout = (stdout + s).slice(-CHILD_OUTPUT_BYTES);
      else stderr = (stderr + s).slice(-4000);
    });
    this.exec = req;
    const { code } = (await req.answer) as { code: number };
    this.exec = null;
    await this.reachedOut();
    if (this.line.stopped()) throw new Error("stopped");
    if (code !== 0) throw new Error(`${label ?? path.basename(argv[0])} exited ${code}${label ? "" : `: ${stderr.trim().slice(-1000)}`}`);
    return stdout;
  }

  /** What its proxy let through and refused since the last command, into the log, and the totals into the result. */
  private async reachedOut(): Promise<void> {
    const r = (await askVm({ verb: "egress", job: this.job!.id }).answer.catch(() => null)) as VmEgressReport | null;
    if (!r) return;
    if (r.lines.length) this.line.say(`${r.lines.map((l) => `  ${l}`).join("\n")}\n`);
    this.reached.reached = r.reached;
    this.reached.refused = r.refused;
  }

  isDir(at: string): Promise<boolean> {
    return this.run(["/bin/test", "-d", at], { cwd: VM_HOME }).then(
      () => true,
      () => false,
    );
  }

  async remove(at: string): Promise<void> {
    await this.run(["/bin/rm", "-rf", "--", at], { cwd: VM_HOME });
  }

  scratch(kind: "results" | "archive" | "sims", jobId: string): string {
    if (kind === "sims") return path.posix.join(VM_HOME, "sims");
    return kind === "results" ? VM_RESULTS : path.posix.join(VM_HOME, "archive", safeJobId(jobId));
  }

  /** The companion the host's copy put on its read-only mount at checkout, and a recording's ffmpeg and sharp beside it; no Appium, which a VM's image doesn't carry. */
  async journeyTools(appium: boolean, record = false): Promise<JourneyTools> {
    if (appium) throw new Error("this Mac runs builds in VMs, which carry no Appium: install it in the check's own steps, or drive the simulator with idb (IDB_COMPANION) and its web inspector");
    if (record && !this.composeIn) throw new Error("this recording's ffmpeg and sharp weren't put on its VM's mount");
    const companion = path.posix.join(VM_IN, path.basename(journeyCompanionDir()), "idb_companion");
    const compose = record ? { ffmpeg: path.posix.join(VM_IN, VM_FFMPEG), sharp: path.posix.join(VM_IN, VM_SHARP) } : null;
    return { companion, node: "node", appium: null, compose };
  }

  /** On the VM's read-only mount, where checkout put it beside the companion. */
  async putKit(): Promise<string> {
    if (!this.kitIn) throw new Error("this recording's kit wasn't put on its VM's mount");
    return path.posix.join(VM_IN, VM_KIT);
  }

  /** Put on its read-only mount at checkout, as its kit is. */
  async putChangedPaths(): Promise<string> {
    if (!this.changedIn) throw new Error("this job's changed paths weren't put on its VM's mount");
    return path.posix.join(VM_IN, VM_CHANGED);
  }

  /** Tarred onto the VM's writable mount, and unpacked here by `unpackOut`. */
  async bringOut(dir: string, name: string, into: string, kind: "dir" | "file" = "dir"): Promise<string> {
    outName(name);
    const tar = `out-${++this.outs}.tar`;
    await this.run(["/usr/bin/tar", "-cf", path.posix.join(VM_OUT, tar), "-C", dir, name], { cwd: VM_HOME });
    return unpackOut(path.join(this.vm!.out, tar), name, into, kind);
  }

  /** Its forwards listen on the host's side of its bridge, beside its proxy, and the helper's anchor lets this VM alone reach them. */
  forwardHost(): string {
    if (!this.proxy) throw new Error("the VM isn't up, for its forwards");
    return this.proxy.host;
  }

  /** The anchor lets this VM reach its proxy for as long as it runs, and these forward ports while they are open. */
  async fence(ports: number[], open: boolean): Promise<void> {
    const id = this.job!.id;
    // Once its VM has gone, end() has taken it out of the anchor, and the forwards closing after it mustn't put it back.
    if (!this.vm || !this.ip || !this.proxy) return;
    this.agent.vmFences.set(id, { ip: this.ip, ports: [this.proxy.port, ...(open ? ports : [])] });
    await this.agent.fenceVms();
  }

  async openSigning(): Promise<Signing> {
    throw new Error("a VM holds no identity: its build is signed on the host after it has gone");
  }

  stop(): void {
    this.exec?.close();
  }

  async end(): Promise<void> {
    this.guestWatch?.close();
    this.guestWatch = null;
    if (!this.vm) return;
    this.vm = null;
    for (const at of this.copiedIn.splice(0)) await removeTree(at).catch((e: Error) => this.line.say(`  removing ${path.basename(at)} from its mount: ${e.message}\n`));
    await this.agent.endVm(this.job!.id, this.line.say).catch((e: Error) => {
      throw new Error(`deleting the VM: ${e.message}`);
    });
  }

  release(): void {}
}

/** A job this agent is running. A lease's device, companion and Appium are what its tunnels and sends reach, by its id (AFK-695). */
interface Held {
  kind: string;
  slot: number;
  stop: () => Promise<void>;
  /** A lease's session, and the lease user it runs as on a Mac with the root helper (AFK-1005). */
  sessionId?: string;
  user?: string | null;
  socket?: string;
  udid?: string;
  set?: string;
  /** The iOS a lease's device is on, "iOS 26.5". */
  runtime?: string | null;
  appium?: number;
  /** Its screen recordings in progress and their turn watchers, each with the signal that stops it whole, stopped with it (AFK-695, AFK-2687). */
  recorders?: Map<ChildProcess, NodeJS.Signals>;
  /** The session's ports it reaches (AFK-896), by port: where this Mac listens for each, closed with it. */
  reach?: Map<number, { localPort: number; close: () => void }>;
}

/**
 * A recording of a lease's screen, by afk's id for it (AFK-928): recording,
 * or finished and kept for afk to fetch, until its file has gone to afk.
 */
interface Take {
  id: string;
  leaseId: string;
  file: string;
  /** Its lease user's, where that user recorded it: its file is read only where it is still that user's own (AFK-2099). */
  uid?: number;
  /** afk's socket for it, or null while afk is away. */
  ws: WebSocket | null;
  stopping: boolean;
  sending: boolean;
  /** Its turns once it has stopped, or null where it made no file. */
  finished: Promise<ScreenTurn[] | null>;
  stop: () => void;
  startedAt: number;
  /** Set once its simctl has exited: it records no more. */
  ended?: boolean;
  /** Set while it is finished and nobody holds it: deleted after this. */
  keptUntil?: number;
}

/** afk answered, and said no (a 4xx but a 408 or 429): unlike a timeout or a 503, sending it again will not help. */
class Refused extends Error {}

/** The gap before a held report's next try, growing by as much at each failure up to 30 s (AFK-6104). */
const REPORT_BACKOFF_MS = Number(process.env.AFK_MAC_REPORT_BACKOFF_MS ?? 2_000);
/** How long a report goes on being tried before it is given up (AFK-6104): past an outage of the hub's such as 8 Nov 2026's 11 minutes (AFK-5764). */
const REPORT_GIVE_UP_MS = Number(process.env.AFK_MAC_REPORT_GIVE_UP_MS ?? 30 * 60_000);

/** A report given up on after afk went unanswered for longer than its bound, or once it no longer mattered (AFK-6104). */
export class ReportGaveUp extends Error {}

/**
 * The one hold on this agent's reports to afk (AFK-6104, Verification
 * standard 2.35), as the cell agent's: a report that fails on the way
 * holds them all, one at a time tries after a gap of `backoffMs` times the
 * failures so far, at most 30 s, and the first that gets through lifts it.
 * A refusal holds nothing and goes back to the sender. A report still
 * failing `giveUpMs` after it was first sent is given up, and so is one
 * whose `stop` says it no longer matters.
 */
export class ReportHold {
  failures = 0;
  private turn: Promise<void> = Promise.resolve();
  private readonly refused: (e: unknown) => boolean;
  private readonly backoffMs: number;
  private readonly giveUpMs: number;
  private readonly say: (line: string) => void;

  constructor(refused: (e: unknown) => boolean, backoffMs: number, giveUpMs: number, say: (line: string) => void) {
    this.refused = refused;
    this.backoffMs = backoffMs;
    this.giveUpMs = giveUpMs;
    this.say = say;
  }

  gap(): number {
    return Math.min(30_000, this.backoffMs * this.failures);
  }

  async send(what: string, post: () => Promise<unknown>, stop: () => boolean = () => false): Promise<void> {
    const began = Date.now();
    const failed = (e: unknown): void => {
      if (this.refused(e) || stop()) throw e;
      this.failures++;
      const waited = Date.now() - began;
      if (waited >= this.giveUpMs) throw new ReportGaveUp(`afk has not taken ${what} in ${Math.round(waited / 60_000)} min, so it was given up: ${(e as Error).message}`);
      this.say(`${what} did not reach afk (${(e as Error).message}); held, it goes again in ${this.gap() / 1000} s (failure ${this.failures})`);
    };
    for (;;) {
      if (this.failures === 0) {
        try {
          await post();
          return;
        } catch (e) {
          failed(e);
          continue;
        }
      }
      // Held: wait for the try under way, then take the next one.
      const before = this.turn;
      let done!: () => void;
      this.turn = new Promise((r) => (done = r));
      try {
        await before;
        if (this.failures === 0) continue;
        await new Promise((r) => setTimeout(r, this.gap()));
        if (stop()) throw new ReportGaveUp(`${what} is no longer wanted`);
        try {
          await post();
          if (this.failures > 0) this.say(`${what} reached afk: the hold on reports is lifted after ${this.failures} failure(s)`);
          this.failures = 0;
          return;
        } catch (e) {
          failed(e);
        }
      } finally {
        done();
      }
    }
  }
}

/** Run a command for a while and take what it said: dns-sd browses and resolves until it is stopped. */
function sample(file: string, args: string[], ms: number): Promise<string> {
  return new Promise((resolve) => {
    let said = "";
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout?.on("data", (d: Buffer) => (said += d.toString()));
    const timer = setTimeout(() => child.kill("SIGTERM"), ms);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(said);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(said);
    });
  });
}

/**
 * Send `query` to `port` at each target and take every reply for `ms`. It
 * sends from that port where it is free, since some printers answer to it
 * rather than to where the query came from, and from any port where not.
 */
export function sweepUdp(port: number, query: Buffer, targets: string[], ms: number): Promise<{ msg: Buffer; from: string }[]> {
  return new Promise((resolve) => {
    const got: { msg: Buffer; from: string }[] = [];
    let socket = createSocket({ type: "udp4", reuseAddr: true });
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(timer);
      socket.close();
      resolve(got);
    };
    const start = () => {
      socket.on("message", (msg, from) => got.push({ msg, from: from.address }));
      socket.setBroadcast(true);
      for (const to of targets) socket.send(query, port, to, () => undefined);
      timer = setTimeout(done, ms);
    };
    socket.once("error", () => {
      socket.close();
      socket = createSocket("udp4");
      socket.once("error", () => resolve(got));
      socket.bind(0, () => {
        socket.on("error", () => undefined);
        start();
      });
    });
    socket.bind(port, () => {
      socket.removeAllListeners("error");
      socket.on("error", () => undefined);
      start();
    });
  });
}

/** `each` on every item, `together` at a time: all of them, never only the first few. */
export async function inTurns<T>(items: T[], together: number, each: (item: T) => Promise<void>): Promise<void> {
  const n = Math.max(1, Math.floor(together));
  for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(each));
}

/**
 * The printers and tills on this Mac's network (AFK-644): CUPS's driverless
 * destinations, Bonjour's raw (`_pdl-datastream`, port 9100) printers, the Epson
 * and Star receipt printers that answer their maker's broadcast (AFK-9544),
 * `AFK_MAC_PRINTERS` for any that do not advertise, and the iPhones and
 * iPads paired with this Mac. Each source that fails reports nothing.
 */
async function discoverNetwork(): Promise<MacNetworkDevice[]> {
  const cups = parseLpstatE(await run("/usr/bin/lpstat", ["-l", "-e"], { timeout: 15_000 }).catch(() => ""));
  const instances = parseBrowse(await sample("/usr/bin/dns-sd", ["-B", "_pdl-datastream._tcp", "local."], 3_000), "_pdl-datastream._tcp");
  const raw: MacNetworkDevice[] = [];
  // Every printer found is resolved, as many dns-sd at once as the Mac has cores, so a busy network
  // never spawns a process per printer together; each takes 2 s at most (AFK-8995).
  await inTurns(instances, availableParallelism(), async (instance) => {
    const at = parseResolve(await sample("/usr/bin/dns-sd", ["-L", instance, "_pdl-datastream._tcp", "local."], 2_000));
    if (at) raw.push({ kind: "printer", name: instance, host: at.host, port: at.port, ...(at.model ? { model: at.model } : {}) });
  });
  const targets = broadcastAddresses(networkInterfaces());
  const vendors = await Promise.all(
    (Object.keys(VENDOR_DISCOVERY) as PrinterVendor[]).map(async (vendor) => {
      const v = VENDOR_DISCOVERY[vendor];
      const replies = await sweepUdp(v.port, v.query, targets, 2_000);
      const found: MacNetworkDevice[] = [];
      const arps = new Map<string, Buffer | null>();
      for (const r of replies) {
        // A maker whose reply holds no MAC is read from the ARP table, which its reply has just filled (AFK-9766),
        // once per address, since a printer answers each broadcast address it hears.
        if (v.mac === null && !arps.has(r.from)) arps.set(r.from, parseArp(await run("/usr/sbin/arp", ["-n", r.from], { timeout: 2_000 }).catch(() => "")));
        const d = parseVendorReply(vendor, r.msg, r.from, arps.get(r.from) ?? null);
        if (d) found.push(d);
      }
      return found;
    }),
  );
  const printers = mergePrinters(cups, raw, ...vendors, parsePrinterOverrides(process.env.AFK_MAC_PRINTERS));
  let tills: MacNetworkDevice[] = [];
  const out = path.join(tmpdir(), `afk-devicectl-${process.pid}.json`);
  try {
    await run("/usr/bin/xcrun", ["devicectl", "list", "devices", "--json-output", out], { timeout: 30_000 });
    tills = parseDevicectl(readFileSync(out, "utf8"));
  } catch (e) {
    log("could not list paired devices:", (e as Error).message);
  } finally {
    rmSync(out, { force: true });
  }
  return [...printers, ...tills];
}

/** Print on a printer on this Mac's network: through CUPS, or raw on its socket. */
async function print(args: MacTasks["print"]["args"]): Promise<MacTasks["print"]["result"]> {
  const data = Buffer.from(String(args.data ?? ""), "base64");
  if (data.length === 0) throw new Error("there is nothing to print");
  if (args.way === "raw") {
    const host = String(args.host ?? "");
    const port = Number(args.port);
    if (!host || !port) throw new Error(`${String(args.printer)} has no socket to print on`);
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host, port });
      socket.setTimeout(30_000, () => socket.destroy(new Error(`${host}:${port} did not take the print in 30s`)));
      socket.on("error", reject);
      socket.on("close", (failed) => (failed ? undefined : resolve()));
      socket.on("connect", () => socket.end(data));
    });
    log(`printed ${data.length} bytes raw on ${String(args.printer)}`);
    return { sent: data.length };
  }
  const destination = String(args.destination ?? "");
  if (!destination) throw new Error(`CUPS does not offer ${String(args.printer)}`);
  const dir = path.join(WORK, "print");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${process.pid}-${Date.now()}`);
  writeFileSync(file, data);
  try {
    const said = await run(
      "/usr/bin/lp",
      ["-d", destination, "-n", String(Number(args.copies) || 1), ...(args.title ? ["-t", String(args.title)] : []), file],
      { timeout: 120_000 },
    );
    log(`printed ${data.length} bytes on ${String(args.printer)} through CUPS`);
    return { request: lpRequestId(said), said: said.trim() };
  } finally {
    rmSync(file, { force: true });
  }
}

// ── Signing (AFK-645) ─────────────────────────────────────────────────────

/** Where each signing job's keychain and files are, deleted with it; anything left after a crash is reaped at start. */
const SIGNING_ROOT = path.join(WORK, "signing");
/** Where Xcode looks for profiles: Xcode 16 and later, then earlier. */
const PROFILE_DIRS = [
  path.join(homedir(), "Library", "Developer", "Xcode", "UserData", "Provisioning Profiles"),
  path.join(homedir(), "Library", "MobileDevice", "Provisioning Profiles"),
];

function runWith(file: string, args: string[], input: string, opts: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: opts.timeout ?? 120_000, encoding: "utf8", env: opts.env ?? process.env }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout + stderr),
    );
    child.stdin?.end(input);
  });
}

/** The user's keychain search list is one list for the whole Mac's user: every change to it goes through here, one at a time. */
let searchListTurn: Promise<unknown> = Promise.resolve();
function changeSearchList(change: (list: string[]) => string[]): Promise<void> {
  const next = searchListTurn.then(async () => {
    const list = parseKeychainList(await run("/usr/bin/security", ["list-keychains", "-d", "user"]));
    const want = change(list);
    if (want.join("\n") !== list.join("\n")) await run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...want]);
  });
  searchListTurn = next.catch(() => {});
  return next;
}

/** A signing job's identity, imported for it alone, and what `done` takes away again. */
export interface Signing {
  keychain: string;
  /** The identity's SHA-1, which codesign and an export take. */
  identity: string;
  name: string;
  teamId: string | null;
  /** Each profile, and where this agent's copy of it is while the job runs (not a build user's). */
  profiles: { uuid: string; name: string; bundleId: string | null; file?: string }[];
  /** Each of the material's files, by variable, for the steps' environment. */
  files: Record<string, string>;
  /** A directory holding `AuthKey_<id>.p8`, for altool's API_PRIVATE_KEYS_DIR. */
  keysDir: string | null;
  /** That key's id and issuer, which are not secret. */
  asc: { keyId: string; issuerId: string } | null;
  done: () => Promise<void>;
}

const openSignings = new Map<string, Signing>();

/**
 * The four keys a job needs from a decoded profile, each read on its own
 * (AFK-1252). A real profile holds <date> and <data> values (CreationDate,
 * DeveloperCertificates), which plutil's JSON conversion refuses, so the
 * whole plist is never converted.
 */
export async function readProfilePlist(plist: string): Promise<{ uuid: string; name: string; teamId: string | null; appId: string }> {
  const read = async (key: string) => (await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]).catch(() => "")).trim() || null;
  const uuid = await read("UUID");
  const name = await read("Name");
  if (!uuid || !name) throw new Error("a profile with no UUID or name");
  return { uuid, name, teamId: await read("TeamIdentifier.0"), appId: (await read("Entitlements.application-identifier")) ?? "" };
}

/**
 * A profile's plist, out of its signed envelope. Not `security cms -D`,
 * which imports the signer's certificates into the user's default keychain
 * and fails without one ("cert import failed: Write permissions error"), as
 * for afk-agent, which never logs in (AFK-1682). The signature is Apple's
 * and is not what makes a profile trusted here, so its chain isn't checked.
 */
export function decodeProfileArgs(file: string, out: string): string[] {
  return ["smime", "-verify", "-noverify", "-inform", "DER", "-in", file, "-out", out];
}

async function readProfile(file: string): Promise<{ uuid: string; name: string; teamId: string | null; appId: string }> {
  const plist = `${file}.plist`;
  await run("/usr/bin/openssl", decodeProfileArgs(file, plist));
  try {
    return await readProfilePlist(plist);
  } finally {
    rmSync(plist, { force: true });
  }
}

/**
 * Import a job's identity and install its profiles (AFK-645): a keychain of
 * the job's own, unlocked with a password nobody else learns, put on the
 * user's search list for the job because xcodebuild finds identities only
 * there. Every secret goes through files in a mode-700 directory and
 * `security -i` on a pipe, never on a command line. The key and the .p12
 * are deleted as soon as the keychain has them.
 */
async function openSigning(jobId: string, m: SigningMaterial, say: (s: string) => void): Promise<Signing> {
  const dir = path.join(SIGNING_ROOT, safeJobId(jobId));
  await reapSigningDir(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const keychain = path.join(dir, "signing.keychain-db");
  const installed: string[] = [];
  const record = () => writeFileSync(path.join(dir, "installed.json"), JSON.stringify({ keychain, profiles: installed }));
  record();
  const signing: Signing = {
    keychain,
    identity: "",
    name: "",
    teamId: null,
    profiles: [],
    files: {},
    keysDir: null,
    asc: null,
    done: async () => {
      openSignings.delete(jobId);
      await reapSigningDir(dir);
      say(`▸ signing identity removed from this Mac\n`);
    },
  };
  openSignings.set(jobId, signing);
  try {
    const p12 = path.join(dir, "id.p12");
    const keychainPassword = randomBytes(24).toString("hex");
    const p12Password = await makeP12(dir, m, p12, say);
    await runWith(
      "/usr/bin/security",
      ["-i"],
      [
        `create-keychain -p ${keychainPassword} ${keychain}`,
        `set-keychain-settings ${keychain}`,
        `unlock-keychain -p ${keychainPassword} ${keychain}`,
        `import ${p12} -k ${keychain} -f pkcs12 -P ${p12Password} -T /usr/bin/codesign -T /usr/bin/security`,
        `set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${keychainPassword} ${keychain}`,
        "",
      ].join("\n"),
    );
    rmSync(p12, { force: true });
    const identities = parseIdentities(await run("/usr/bin/security", ["find-identity", "-p", "codesigning", keychain]));
    if (identities.length !== 1) throw new Error(`the signing material should make one identity, and made ${identities.length}`);
    signing.identity = identities[0].hash;
    signing.name = identities[0].name;
    await changeSearchList((list) => [keychain, ...list.filter((k) => k !== keychain)]);
    for (const [i, profile] of m.profiles.entries()) {
      const file = path.join(dir, `profile-${i}.mobileprovision`);
      writeFileSync(file, Buffer.from(profile, "base64"));
      const info = await readProfile(file);
      signing.teamId ??= info.teamId;
      signing.profiles.push({ uuid: info.uuid, name: info.name, bundleId: profileBundleId(info.appId, info.teamId), file });
      for (const into of PROFILE_DIRS) {
        mkdirSync(into, { recursive: true });
        const at = path.join(into, `${info.uuid}.mobileprovision`);
        // A profile this Mac already had is left as it was, and kept.
        if (existsSync(at)) continue;
        cpSync(file, at);
        installed.push(at);
        record();
      }
    }
    for (const [name, content] of Object.entries(m.files ?? {})) {
      const filesDir = path.join(dir, "files");
      mkdirSync(filesDir, { recursive: true, mode: 0o700 });
      const at = path.join(filesDir, name);
      writeFileSync(at, Buffer.from(content, "base64"), { mode: 0o600 });
      signing.files[name] = at;
    }
    if (m.ascKey) {
      signing.keysDir = path.join(dir, "keys");
      mkdirSync(signing.keysDir, { recursive: true, mode: 0o700 });
      const p8 = ascKeyPem(m.ascKey.p8);
      writeFileSync(path.join(signing.keysDir, `AuthKey_${m.ascKey.keyId}.p8`), p8, { mode: 0o600 });
      signing.asc = { keyId: m.ascKey.keyId, issuerId: m.ascKey.issuerId };
    }
    say(`▸ signing as "${signing.name}" from a keychain of this job's own${signing.profiles.length ? `, with ${signing.profiles.map((p) => `"${p.name}"`).join(", ")}` : ""}\n`);
    return signing;
  } catch (e) {
    await signing.done().catch(() => {});
    throw e;
  }
}

/**
 * Sign a VM's app on the host (AFK-1682), as this agent, from the job's own
 * keychain: the VM built it unsigned, so no key ever entered it. The profile
 * for its bundle id goes in as `embedded.mobileprovision`, its frameworks
 * and dylibs are signed first, then the app with the profile's entitlements,
 * its application identifier made the app's own where the profile's is a
 * wildcard. An app extension would need a profile of its own, so an app
 * holding one is refused rather than half signed. The app came from the VM
 * and is untrusted; codesign reads it as data, and nothing in it runs here.
 */
export async function signOnHost(app: string, signing: Signing, say: (s: string) => void): Promise<void> {
  const info = path.join(app, "Info.plist");
  const bundleId = (await run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", info]).catch(() => "")).trim();
  if (!/^[A-Za-z0-9.-]+$/.test(bundleId)) throw new Error("the VM's app names no bundle identifier");
  const plugins = path.join(app, "PlugIns");
  if (existsSync(plugins) && readdirSync(plugins).some((f) => f.endsWith(".appex"))) {
    throw new Error("the app holds an app extension, which signing on the host doesn't sign yet: each needs a profile of its own");
  }
  const profile = profileFor(signing.profiles, bundleId);
  if (!profile?.file) throw new Error(`the signing material holds no profile for ${bundleId}`);
  if (!signing.teamId) throw new Error("the signing material has no profile naming its team");
  const work = path.join(path.dirname(signing.keychain), "resign");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const decoded = path.join(work, "profile.plist");
  const entitlements = path.join(work, "entitlements.plist");
  await run("/usr/bin/openssl", decodeProfileArgs(profile.file, decoded));
  await run("/usr/bin/plutil", ["-extract", "Entitlements", "xml1", "-o", entitlements, decoded]);
  await run("/usr/bin/plutil", ["-replace", "application-identifier", "-string", `${signing.teamId}.${bundleId}`, entitlements]);
  rmSync(path.join(app, "embedded.mobileprovision"), { force: true });
  cpSync(profile.file, path.join(app, "embedded.mobileprovision"));
  const sign = (at: string, more: string[] = []) =>
    run("/usr/bin/codesign", ["--force", "--sign", signing.identity, "--keychain", signing.keychain, "--timestamp=none", ...more, at], { timeout: 300_000 });
  for (const nested of nestedCode(app)) await sign(nested);
  await sign(app, ["--entitlements", entitlements, "--generate-entitlement-der"]);
  await run("/usr/bin/codesign", ["--verify", "--strict", "--deep", app], { timeout: 300_000 });
  say(`▸ signed on the host as "${signing.name}" with "${profile.name}", for ${bundleId}\n`);
}

/** Where Xcode looks for a build user's profiles, in its own home (AFK-2409). */
export function profileDirsOf(home: string): string[] {
  return [path.join(home, "Library", "Developer", "Xcode", "UserData", "Provisioning Profiles"), path.join(home, "Library", "MobileDevice", "Provisioning Profiles")];
}

/**
 * App Store Connect's key as a .p8 file: as it came where it is PEM already,
 * else its bare base64 wrapped. The label is joined at run time, so no secret
 * scanner reads this source line as a key.
 */
export function ascKeyPem(p8: string): string {
  const label = ["PRIVATE", "KEY"].join(" ");
  if (p8.includes(`BEGIN ${label}`)) return p8;
  return `-----BEGIN ${label}-----\n${p8.replace(/\s+/g, "").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

/** Each build user's keychain search list, changed one at a time per user, as this agent's own is. */
const userSearchListTurns = new Map<string, Promise<unknown>>();
function changeSearchListOf(user: LeaseUser, change: (list: string[]) => string[]): Promise<void> {
  const security = (args: string[]) => runIn(user.name, "/usr/bin/security", args, { cwd: user.home, env: {} });
  const next = (userSearchListTurns.get(user.name) ?? Promise.resolve()).then(async () => {
    const list = parseKeychainList(await security(["list-keychains", "-d", "user"]));
    const want = change(list);
    if (want.join("\n") !== list.join("\n")) await security(["list-keychains", "-d", "user", "-s", ...want]);
  });
  userSearchListTurns.set(user.name, next.catch(() => {}));
  return next;
}

/**
 * A job's identity for a build that runs as its repo's build user (AFK-2409):
 * xcodebuild finds identities only on its own user's search list, so the
 * keychain is the build user's, in its home, made and unlocked with a
 * password nobody else learns. This agent makes the .p12 in its own mode-700
 * directory, as `openSigning` does, and stages it with the profiles, the
 * material's files and App Store Connect's key in the user's staging
 * directory, which no other lease user can enter. The product's own build
 * code can read its own key there, as it always could; nothing of another
 * product's is ever staged for it. `done` takes it all away again.
 */
async function openSigningAs(user: LeaseUser, jobId: string, m: SigningMaterial, say: (s: string) => void): Promise<Signing> {
  const id = safeJobId(jobId);
  const dir = path.join(SIGNING_ROOT, id);
  await reapSigningDir(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const give = path.join(dir, "give");
  mkdirSync(give, { mode: 0o700 });
  const home = path.join(user.home, "signing", id);
  const keychain = path.join(home, "signing.keychain-db");
  const as = (file: string, args: string[], input?: string) => runIn(user.name, file, args, { cwd: user.home, env: {}, input });
  const installed: string[] = [];
  let staged: string | null = null;
  const signing: Signing = {
    keychain,
    identity: "",
    name: "",
    teamId: null,
    profiles: [],
    files: {},
    keysDir: null,
    asc: null,
    done: async () => {
      openSignings.delete(jobId);
      await changeSearchListOf(user, (list) => list.filter((k) => k !== keychain)).catch((e: Error) => log(`${user.name}'s keychain search list:`, e.message));
      await as("/usr/bin/security", ["delete-keychain", keychain]).catch(() => "");
      for (const p of installed) await as("/bin/rm", ["-f", p]).catch(() => "");
      await as("/bin/rm", ["-rf", home]).catch(() => "");
      if (staged) unstageForLease(staged, path.join(dir, "back"));
      await reapSigningDir(dir);
      say(`▸ signing identity removed from ${user.name}\n`);
    },
  };
  openSignings.set(jobId, signing);
  try {
    const p12 = path.join(give, "id.p12");
    const keychainPassword = randomBytes(24).toString("hex");
    const p12Password = await makeP12(dir, m, p12, say);
    chmodSync(p12, 0o644);
    const profiles: { file: string; uuid: string }[] = [];
    for (const [i, profile] of m.profiles.entries()) {
      const file = path.join(give, `profile-${i}.mobileprovision`);
      writeFileSync(file, Buffer.from(profile, "base64"), { mode: 0o644 });
      const info = await readProfile(file);
      signing.teamId ??= info.teamId;
      signing.profiles.push({ uuid: info.uuid, name: info.name, bundleId: profileBundleId(info.appId, info.teamId) });
      profiles.push({ file: path.basename(file), uuid: info.uuid });
    }
    const names = Object.keys(m.files ?? {});
    if (names.length) {
      mkdirSync(path.join(give, "files"), { mode: 0o755 });
      for (const [name, content] of Object.entries(m.files ?? {})) writeFileSync(path.join(give, "files", name), Buffer.from(content, "base64"), { mode: 0o644 });
    }
    if (m.ascKey) {
      mkdirSync(path.join(give, "keys"), { mode: 0o755 });
      const p8 = ascKeyPem(m.ascKey.p8);
      writeFileSync(path.join(give, "keys", `AuthKey_${m.ascKey.keyId}.p8`), p8, { mode: 0o644 });
      signing.asc = { keyId: m.ascKey.keyId, issuerId: m.ascKey.issuerId };
    }
    staged = stageForLease(give, user.staging);
    signing.files = Object.fromEntries(names.map((n) => [n, path.join(staged!, "files", n)]));
    if (m.ascKey) signing.keysDir = path.join(staged, "keys");
    await as("/bin/mkdir", ["-p", "-m", "700", home]);
    await as(
      "/usr/bin/security",
      ["-i"],
      [
        `create-keychain -p ${keychainPassword} ${keychain}`,
        `set-keychain-settings ${keychain}`,
        `unlock-keychain -p ${keychainPassword} ${keychain}`,
        `import ${path.join(staged, "id.p12")} -k ${keychain} -f pkcs12 -P ${p12Password} -T /usr/bin/codesign -T /usr/bin/security`,
        `set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${keychainPassword} ${keychain}`,
        "",
      ].join("\n"),
    );
    const identities = parseIdentities(await as("/usr/bin/security", ["find-identity", "-p", "codesigning", keychain]));
    if (identities.length !== 1) throw new Error(`the signing material should make one identity, and made ${identities.length}`);
    signing.identity = identities[0].hash;
    signing.name = identities[0].name;
    await changeSearchListOf(user, (list) => [keychain, ...list.filter((k) => k !== keychain)]);
    for (const p of profiles) {
      for (const into of profileDirsOf(user.home)) {
        const at = path.join(into, `${p.uuid}.mobileprovision`);
        // A profile the user already had is left as it was, and kept.
        if (await as("/bin/test", ["-e", at]).then(() => true, () => false)) continue;
        await as("/bin/mkdir", ["-p", into]);
        await as("/bin/cp", [path.join(staged, p.file), at]);
        installed.push(at);
      }
    }
    say(`▸ signing as "${signing.name}" from a keychain of this job's own in ${user.name}'s home${signing.profiles.length ? `, with ${signing.profiles.map((p) => `"${p.name}"`).join(", ")}` : ""}\n`);
    return signing;
  } catch (e) {
    await signing.done().catch(() => {});
    throw e;
  }
}

/** Take a signing job's keychain off the search list, delete it, its profiles and its directory. Harmless on what is already gone. */
async function reapSigningDir(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  let installed: { keychain?: string; profiles?: string[] } = {};
  try {
    installed = JSON.parse(readFileSync(path.join(dir, "installed.json"), "utf8"));
  } catch {
    // Nothing installed yet.
  }
  const keychain = installed.keychain ?? path.join(dir, "signing.keychain-db");
  await changeSearchList((list) => list.filter((k) => k !== keychain)).catch((e: Error) => log("keychain search list:", e.message));
  if (existsSync(keychain)) await run("/usr/bin/security", ["delete-keychain", keychain]).catch((e: Error) => log(`deleting ${keychain}:`, e.message));
  for (const p of installed.profiles ?? []) rmSync(p, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

/** At start: a signing job a crash or a kill left behind is taken away, so no identity outlives its job. */
async function reapSigning(): Promise<void> {
  await changeSearchList((list) => list.filter((k) => !k.startsWith(`${SIGNING_ROOT}/`))).catch(() => {});
  if (!existsSync(SIGNING_ROOT)) return;
  for (const d of readdirSync(SIGNING_ROOT)) {
    log(`removing signing job ${d}'s identity, left behind`);
    await reapSigningDir(path.join(SIGNING_ROOT, d));
  }
}

// ── Tills (AFK-645) ───────────────────────────────────────────────────────

const devicectl = (args: string[], timeout = 120_000) => run("/usr/bin/xcrun", ["devicectl", ...args], { timeout });

/** devicectl's JSON answer to a command, read from the file it writes. */
async function devicectlJson(args: string[], timeout?: number): Promise<string> {
  const out = path.join(tmpdir(), `afk-devicectl-${process.pid}-${randomBytes(4).toString("hex")}.json`);
  try {
    await devicectl([...args, "--quiet", "--json-output", out], timeout);
    return readFileSync(out, "utf8");
  } finally {
    rmSync(out, { force: true });
  }
}

/** A till paired with this Mac, by its identifier; nothing else is reached. */
async function pairedTill(identifier: unknown): Promise<{ identifier: string; udid: string; name: string }> {
  const id = String(identifier ?? "");
  if (!/^[0-9A-F-]{20,60}$/i.test(id)) throw new Error("that is not a till's identifier");
  const till = tillOf(await devicectlJson(["list", "devices"], 30_000), id);
  if (!till) throw new Error(`no till ${id} is paired with this Mac`);
  return till;
}

let fetchingPmd: Promise<string> | null = null;

/** pymobiledevice3 in a venv of its own under AFK_HOME/tools, installed on first use as Appium is. A venv names its own path, so it is made where it lives, and counts once it is marked whole. */
function ensurePymobiledevice3(): Promise<string> {
  const home = path.join(AFK_HOME, "tools", `pymobiledevice3-${PYMOBILEDEVICE3_VERSION}`);
  const bin = path.join(home, "bin", "pymobiledevice3");
  const whole = path.join(home, ".installed");
  if (existsSync(whole)) return Promise.resolve(bin);
  return (fetchingPmd ??= (async () => {
    log(`installing pymobiledevice3 ${PYMOBILEDEVICE3_VERSION} under ${home}`);
    rmSync(home, { recursive: true, force: true });
    try {
      await run("/usr/bin/python3", ["-m", "venv", home], { timeout: 120_000 });
      await run(path.join(home, "bin", "pip"), ["install", "--quiet", `pymobiledevice3==${PYMOBILEDEVICE3_VERSION}`], { timeout: 900_000 });
      writeFileSync(whole, `${PYMOBILEDEVICE3_VERSION}\n`);
      return bin;
    } catch (e) {
      rmSync(home, { recursive: true, force: true });
      throw new Error(`could not install pymobiledevice3: ${(e as Error).message.slice(-500)}`);
    }
  })().finally(() => {
    fetchingPmd = null;
  }));
}

/**
 * What a session's till lease does on its till (AFK-645), through the Mac
 * it is paired with: launch and terminate an app (devicectl), list what is
 * installed, and take a screenshot (pymobiledevice3, through its userspace
 * tunnel: no root). Taps stay with a person at the venue.
 */
async function tillTask(args: MacTasks["till"]["args"]): Promise<MacTasks["till"]["result"]> {
  const till = await pairedTill(args.device);
  const bundleId = typeof args.bundleId === "string" && /^[A-Za-z0-9.-]{1,200}$/.test(args.bundleId) ? args.bundleId : null;
  if (args.op === "screenshot") {
    const bin = await ensurePymobiledevice3();
    const shot = path.join(tmpdir(), `afk-till-${process.pid}-${randomBytes(4).toString("hex")}.png`);
    try {
      await run(bin, ["developer", "dvt", "screenshot", "--userspace", "--udid", till.udid, shot], { timeout: 60_000 });
      // A full-size screen is a few MB as PNG: a still the screens show is enough at this size.
      await run("/usr/bin/sips", ["-Z", "1200", shot], { timeout: 30_000 }).catch(() => "");
      return { png: readFileSync(shot).toString("base64"), via: `pymobiledevice3 ${PYMOBILEDEVICE3_VERSION}`, at: new Date().toISOString() };
    } finally {
      rmSync(shot, { force: true });
    }
  }
  if (args.op === "apps") {
    const json = JSON.parse(await devicectlJson(["device", "info", "apps", "--device", till.identifier, ...(bundleId ? ["--bundle-id", bundleId] : [])])) as {
      result?: { apps?: { bundleIdentifier?: string; name?: string; version?: string; bundleVersion?: string }[] };
    };
    return { apps: (json.result?.apps ?? []).map((a) => ({ bundleId: a.bundleIdentifier, name: a.name, version: a.version, build: a.bundleVersion })) };
  }
  if (!bundleId) throw new Error("name the app's bundle id");
  if (args.op === "launch") {
    await devicectl(["device", "process", "launch", "--device", till.identifier, "--terminate-existing", bundleId]);
    log(`launched ${bundleId} on ${till.name}`);
    return { launched: bundleId };
  }
  if (args.op === "terminate") {
    const apps = JSON.parse(await devicectlJson(["device", "info", "apps", "--device", till.identifier, "--bundle-id", bundleId])) as { result?: { apps?: { url?: string }[] } };
    const url = apps.result?.apps?.[0]?.url;
    if (!url) throw new Error(`${bundleId} is not installed on ${till.name}`);
    const pids = appPids(await devicectlJson(["device", "info", "processes", "--device", till.identifier]), url);
    for (const pid of pids) await devicectl(["device", "process", "terminate", "--device", till.identifier, "--pid", String(pid)]);
    log(`terminated ${bundleId} on ${till.name} (${pids.length} process${pids.length === 1 ? "" : "es"})`);
    return { terminated: pids.length };
  }
  throw new Error(`a till does not ${String(args.op)}`);
}

function touch(dir: string): void {
  try {
    const now = new Date();
    utimesSync(dir, now, now);
  } catch {
    // Gone.
  }
}

/** Remove what under `dir` has gone unused longer than `ms`, each by `removeTree`, but what the job `keep` names made. */
export async function pruneOld(dir: string, ms: number, keep?: string): Promise<void> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    // The job that just ended keeps what it made, whatever its files' mtimes say against this clock (AFK-9846).
    if (keep && (name === keep || name.startsWith(`${keep}.`))) continue;
    const at = path.join(dir, name);
    let old = false;
    try {
      old = Date.now() - statSync(at).mtimeMs > ms;
    } catch {
      // Raced.
    }
    if (old) await removeTree(at).catch((e: Error) => log(`pruning ${at}:`, e.message));
  }
}

/** Stamp a repo's DerivedData and checkout in a slot as built now, which `holdSlot` reads. */
function markUsed(slotDir: string, repo: { slug: string; name: string }): void {
  const now = new Date();
  for (const at of [path.join(slotDir, "DerivedData", `${repo.slug}-${repo.name}`), path.join(slotDir, "src", repo.slug, repo.name)]) {
    try {
      utimesSync(at, now, now);
    } catch {
      // Not made yet.
    }
  }
}

/** A repo's share of a build slot: its key (`<slug>-<name>`), what it holds, and when it was last built. */
export interface SlotRepo {
  key: string;
  bytes: number;
  usedAt: number;
}

/**
 * Which repos to take out of a slot to bring it under `max` (AFK-872): the
 * one built longest ago first. The repo just built and any built within
 * `SLOT_IN_USE_MS` stay, so a slot whose current repo alone is over keeps it.
 */
export function slotEvictions(repos: SlotRepo[], current: string, now: number, max = SLOT_MAX_BYTES): string[] {
  let bytes = repos.reduce((n, r) => n + r.bytes, 0);
  const out: string[] = [];
  for (const r of [...repos].sort((a, b) => a.usedAt - b.usedAt)) {
    if (bytes <= max) break;
    if (r.key === current || now - r.usedAt < SLOT_IN_USE_MS) continue;
    out.push(r.key);
    bytes -= r.bytes;
  }
  return out;
}

/** A directory's size on disk, from du; 0 where it is not there. */
async function diskBytes(at: string): Promise<number> {
  if (!existsSync(at)) return 0;
  const said = await run("du", ["-sk", at], { timeout: 120_000 }).catch(() => "0");
  return (parseInt(said, 10) || 0) * 1024;
}

/**
 * Hold a build slot to `SLOT_MAX_BYTES` (AFK-872), after each build or test
 * in it: every repo built there keeps its DerivedData and its checkout warm
 * until the slot is over, then the repo built longest ago loses both.
 */
export async function holdSlot(slotDir: string, current: string, now = Date.now(), max = SLOT_MAX_BYTES): Promise<string[]> {
  const derivedRoot = path.join(slotDir, "DerivedData");
  const srcRoot = path.join(slotDir, "src");
  const paths = new Map<string, string[]>();
  if (existsSync(srcRoot)) {
    for (const slug of readdirSync(srcRoot)) {
      const slugDir = path.join(srcRoot, slug);
      if (!statSync(slugDir).isDirectory()) continue;
      for (const name of readdirSync(slugDir)) paths.set(`${slug}-${name}`, [path.join(slugDir, name), path.join(derivedRoot, `${slug}-${name}`)]);
    }
  }
  if (existsSync(derivedRoot)) for (const key of readdirSync(derivedRoot)) if (!paths.has(key)) paths.set(key, [path.join(derivedRoot, key)]);
  const repos: SlotRepo[] = [];
  for (const [key, at] of paths) {
    const there = at.filter((p) => existsSync(p));
    if (!there.length) continue;
    let bytes = 0;
    for (const p of there) bytes += await diskBytes(p);
    repos.push({ key, bytes, usedAt: Math.max(...there.map((p) => statSync(p).mtimeMs)) });
  }
  const out = slotEvictions(repos, current, now, max);
  for (const key of out) {
    for (const p of paths.get(key)!) await removeTree(p);
    log(`${path.basename(slotDir)}: ${key} removed to keep the slot under ${Math.round(max / 2 ** 30)} GB`);
  }
  if (existsSync(srcRoot)) {
    for (const slug of readdirSync(srcRoot)) {
      const slugDir = path.join(srcRoot, slug);
      if (statSync(slugDir).isDirectory() && readdirSync(slugDir).length === 0) await removeTree(slugDir);
    }
  }
  return out;
}

/** Where a build's app is kept on this Mac: the one .app under its job's folder. */
function keptApp(jobId: string): string | null {
  const dir = path.join(WORK, "builds", jobId);
  const app = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".app")) : undefined;
  return app ? path.join(dir, app) : null;
}

/** Where a test's result bundle is kept on this Mac. */
function resultBundle(jobId: string): string {
  return path.join(WORK, "results", `${jobId}.xcresult`);
}

/** Wait for a websocket to open. */
function opened(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("could not reach afk's side port"));
  });
}

/** Pass a stream to afk's socket, holding back while it is behind, and close it 1000 when all went, 4000 when not. Whether all went. */
/** The most a composed recording sends, and the most files: what afk keeps of a recording's bundle (`recording-bundle.ts`; wire.test.ts holds them equal). */
export const BUNDLE_MAX_BYTES = 64 * 1024 ** 2;
export const BUNDLE_MAX_FILES = 16;

/**
 * A folder's files as a recording's bundle (AFK-3651), the format afk's
 * `recording-bundle.ts` reads: for each plain file directly in it, a line of
 * JSON naming it and its size, then exactly those bytes. Anything else in it
 * (a folder, a link), or more than afk keeps, throws, so the send fails
 * rather than sending part of it. Each file is opened without following a
 * link and read to the size it had when opened.
 */
export async function* bundleOf(dir: string): AsyncGenerator<Buffer> {
  const names = readdirSync(dir).sort();
  if (names.length > BUNDLE_MAX_FILES) throw new Error(`${path.basename(dir)} holds more than ${BUNDLE_MAX_FILES} files`);
  let total = 0;
  for (const name of names) {
    const fd = openSync(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`${name} in ${path.basename(dir)} is not a plain file`);
      total += st.size;
      if (total > BUNDLE_MAX_BYTES) throw new Error(`${path.basename(dir)} is past ${BUNDLE_MAX_BYTES / 1024 ** 2} MiB`);
      yield Buffer.from(`${JSON.stringify({ path: name, size: st.size })}\n`);
      const chunk = Buffer.alloc(1024 * 1024);
      let left = st.size;
      while (left > 0) {
        const n = readSync(fd, chunk, 0, Math.min(left, chunk.length), null);
        if (n === 0) throw new Error(`${name} in ${path.basename(dir)} ended short`);
        left -= n;
        yield Buffer.from(chunk.subarray(0, n));
      }
    } finally {
      closeSync(fd);
    }
  }
}

async function pump(source: Readable, ws: WebSocket, child: ChildProcess | null): Promise<boolean> {
  let failed = false;
  ws.onclose = () => {
    failed = true;
    source.destroy();
    child?.kill("SIGTERM");
  };
  try {
    for await (const chunk of source) {
      if (failed) return false;
      ws.send(chunk as Uint8Array<ArrayBuffer>);
      while (ws.bufferedAmount > 8 * 1024 * 1024 && ws.readyState === WebSocket.OPEN) await new Promise((r) => setTimeout(r, 20));
    }
    const code = child ? await new Promise<number>((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.on("close", (c) => resolve(c ?? 1)))) : 0;
    if (code !== 0) throw new Error(`tar exited ${code}`);
    while (ws.bufferedAmount > 0 && ws.readyState === WebSocket.OPEN) await new Promise((r) => setTimeout(r, 20));
    if (failed || ws.readyState !== WebSocket.OPEN) return false;
    ws.onclose = null;
    ws.close(1000);
    return true;
  } catch (e) {
    if (failed) return false;
    log("send failed:", (e as Error).message);
    try {
      ws.close(4000, (e as Error).message.slice(0, 120));
    } catch {
      // Closed.
    }
    return false;
  }
}

/** Close a socket if there is one, as it may already be. */
function endSocket(ws: WebSocket | null, code: number, why: string): void {
  try {
    ws?.close(code, why.slice(0, 120));
  } catch {
    // Closed.
  }
}

/** A simulator's web inspector socket, read off the launchd_sim that serves it (AFK-695): the socket Safari's Develop menu reaches. */
async function inspectorSocket(udid: string): Promise<string> {
  if (!UDID.test(udid)) throw new Error("that lease has no device");
  const pid = launchdSimOf(await run("/bin/ps", ["-axo", "pid=,args="]), udid);
  if (!pid) throw new Error(`simulator ${udid} is not booted on this Mac`);
  const socket = inspectorSocketIn(await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-U", "-Fn"]).catch(() => ""));
  if (!socket) throw new Error(`simulator ${udid} has no web inspector socket open yet`);
  return socket;
}

/** SpringBoard's line at each turn of what the screen shows (AFK-677). */
const TURN_PREDICATE = 'process == "SpringBoard" AND eventMessage BEGINSWITH "Active interface orientation changing"';

/** A screen's turn: UIKit's UIInterfaceOrientation (1 portrait, 2 upside down, 3 landscapeRight, 4 landscapeLeft) from `at`, epoch ms. */
export interface ScreenTurn {
  orientation: number;
  at: number;
}

/**
 * One line of `log … --style ndjson`, as the turn it records, or null: SpringBoard
 * writes "Active interface orientation changing from portrait (1) to
 * landscapeRight (3)" whenever what the screen shows turns, whether the device
 * was turned or an app asked for it, and stays portrait for a screen that is
 * (the home screen with the device sideways), which is why the device's own
 * orientation is not read. Its timestamp is `2026-10-11 02:21:46.390469+0100`.
 */
export function parseTurn(line: string): ScreenTurn | null {
  if (!line.startsWith("{")) return null;
  let e: { eventMessage?: unknown; timestamp?: unknown };
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  const m = String(e.eventMessage ?? "").match(/^Active interface orientation changing from .*? to \w+ \((\d)\)/);
  if (!m) return null;
  const at = Date.parse(
    String(e.timestamp ?? "")
      .replace(" ", "T")
      .replace(/(\.\d{3})\d*/, "$1")
      .replace(/([+-]\d\d)(\d\d)$/, "$1:$2"),
  );
  return Number.isFinite(at) ? { orientation: Number(m[1]), at } : null;
}

/**
 * Read a device's turns while it records (AFK-677): `log stream` from now,
 * ready once it says it is filtering, and then the last turn since the device
 * booted, which is the screen's orientation as recording begins. Piped, the
 * stream holds its lines until it exits, and each carries its own time, so
 * `finish` stops it and answers every turn. A device whose log says nothing
 * answers none, and its clip plays as recorded.
 */
function watchTurns(set: string, udid: string, user?: string | null): { child: ChildProcess; stopWith: NodeJS.Signals; ready: Promise<void>; finish: () => Promise<ScreenTurn[]> } {
  const logArgs = (...args: string[]) => ["--set", set, "spawn", udid, "log", ...args, "--style", "ndjson", "--predicate", TURN_PREDICATE];
  const log = (...args: string[]) => asUser(user, xcrunFor(user), ["simctl", ...logArgs(...args)]);
  const turns: ScreenTurn[] = [];
  const streaming = simctlUntilStopped(user, logArgs("stream"));
  const child = spawn(streaming.file, streaming.args, { stdio: ["ignore", "pipe", "pipe"] });
  child.on("error", () => {});
  let buf = "";
  child.stdout?.on("data", (d: Buffer) => {
    const lines = (buf + d.toString()).split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) {
      const t = parseTurn(l);
      if (t) turns.push(t);
    }
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const ready = (async () => {
    await Promise.race([
      new Promise<void>((resolve) => child.stderr?.on("data", (d: Buffer) => d.toString().includes("Filtering") && resolve())),
      closed,
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
    const showing = log("show", "--last", "boot");
    const shown = await run(showing.file, showing.args, { timeout: 30_000 }).catch(() => "");
    const opening = shown.split("\n").map(parseTurn).filter((t): t is ScreenTurn => !!t).at(-1);
    if (opening) turns.push(opening);
  })();
  return {
    child,
    stopWith: streaming.stopWith,
    ready,
    finish: async () => {
      if (child.exitCode == null && child.signalCode == null) child.kill(streaming.stopWith);
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
      const last = parseTurn(buf);
      if (last) turns.push(last);
      return turns.sort((a, b) => a.at - b.at);
    },
  };
}

/**
 * A device's pixels per point (AFK-553, AFK-695): its device type's
 * `mainScreenScale`, an iPhone 17 3 and an SE 2. A rehearsal's clip needs it,
 * and only the device's Mac can read it.
 */
async function deviceScale(set: string, udid: string, user?: string | null): Promise<number | null> {
  const device = parseDevices(await simctlAs(user, ["--set", set, "list", "devices", "-j"])).find((d) => d.udid === udid);
  if (!device?.deviceTypeIdentifier) return null;
  const types = (JSON.parse(await simctl(["list", "devicetypes", "-j"])) as { devicetypes?: { identifier: string; bundlePath: string }[] }).devicetypes ?? [];
  const type = types.find((t) => t.identifier === device.deviceTypeIdentifier);
  if (!type) return null;
  const plist = path.join(type.bundlePath, "Contents", "Resources", "profile.plist");
  const scale = Number((await run("/usr/bin/plutil", ["-extract", "mainScreenScale", "raw", plist])).trim());
  return scale > 0 ? scale : null;
}

/** Sets this agent made on its own (not afk's local ones), unused a week: their devices go first, then the directory. */
async function pruneSets(): Promise<void> {
  const root = path.join(WORK, "sims");
  if (!existsSync(root)) return;
  for (const name of readdirSync(root)) {
    const set = path.join(root, name);
    try {
      if (Date.now() - statSync(set).mtimeMs < SETS_KEPT_MS) continue;
      for (const d of parseDevices(await simctl(["--set", set, "list", "devices", "-j"]))) {
        await simctl(["--set", set, "shutdown", d.udid]).catch(() => {});
        await simctl(["--set", set, "delete", d.udid]).catch(() => {});
      }
      rmSync(set, { recursive: true, force: true });
    } catch {
      // Next time.
    }
  }
}

/** How long a companion may take to bind: about 4 s measured, under load more. */
const COMPANION_UP_MS = 30_000;

/**
 * Where a lease's companion listens (AFK-681): a Unix socket in a directory
 * only this Mac's user can enter. idb-companion 1.6.6 has no host option, and
 * on `--grpc-port` it binds every interface with no authentication; given
 * `--grpc-domain-sock` it holds no TCP listener at all, its debug port
 * included. A socket path must fit in 104 bytes, so it is short.
 */
export function companionSocket(jobId: string, root = companionRoot()): string {
  return path.join(root, `${jobId.replace(/[^0-9a-z]/gi, "").slice(0, 16)}.sock`);
}

/**
 * A lease user owns its staging directory and may change any name in it at
 * any moment (AFK-2099): code running as it, the app under test among it,
 * could put a link where simctl wrote, and this agent, which can read what
 * the lease user can't, would follow it. So a file it wrote is opened without
 * following a link, and taken only where it is a plain file the lease user
 * owns: a link, or a hard link to a file of anyone else's, is refused.
 */
export function openLeaseFile(file: string, uid: number): number {
  return openUntrusted(file, "in the lease's staging directory", uid);
}

/** A file a lease user wrote, read whole by `openLeaseFile`'s rule (AFK-2099). */
export function readLeaseFile(file: string, uid: number): Buffer {
  const fd = openLeaseFile(file, uid);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Pin a lease's companion socket where its lease user can't reach
 * (AFK-2099): the companion binds in the staging directory, where the lease
 * user could swap the name for a link to another lease's companion or the
 * root helper's socket. A hard link in this agent's own directory holds the
 * very socket that is there now (macOS's link() follows a link, so whatever
 * it names is what is checked), and it is kept only where it is a socket its
 * lease user made. Every connection goes to the pinned one.
 */
export function pinLeaseSocket(staged: string, pinned: string, uid: number): void {
  mkdirSync(path.dirname(pinned), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(pinned), 0o700);
  rmSync(pinned, { force: true });
  linkSync(staged, pinned);
  const s = lstatSync(pinned);
  if (!s.isSocket() || s.uid !== uid) {
    rmSync(pinned, { force: true });
    throw new Error("the companion's socket in the lease's staging directory is not one its lease user made, so it is not used");
  }
}

/**
 * Put a directory this agent made into a lease user's staging directory, for
 * it to read (AFK-2099): made and filled where only this agent can write,
 * then moved in under a name nobody can guess. A rename never writes through
 * a link, as `tar -C` would through one planted at a guessable name.
 */
export function stageForLease(made: string, staging: string): string {
  const staged = path.join(staging, `incoming-${randomBytes(12).toString("hex")}`);
  chmodSync(made, 0o755);
  renameSync(made, staged);
  return staged;
}

/**
 * Take a staged directory back and remove it (AFK-2099). The lease user may
 * have swapped it for a link or a directory of its own, so it is moved back
 * where only this agent can reach, and removed only where it is still this
 * agent's: a link goes, and anything else is left where it was moved, out
 * of the lease user's reach, rather than walked by a removal it could race.
 */
export function unstageForLease(staged: string, into: string): void {
  try {
    renameSync(staged, into);
  } catch {
    return;
  }
  const s = lstatSync(into);
  if (s.isSymbolicLink()) unlinkSync(into);
  else if (s.isDirectory() && s.uid === process.getuid!()) rmSync(into, { recursive: true, force: true });
  else log(`${path.basename(staged)} came back as something its lease user made; left at ${into}`);
}

/** This agent's companions' directory: one per `AFK_HOME`, so a scratch agent beside the real one never touches its sockets. */
export function companionRoot(home = AFK_HOME): string {
  return path.join(tmpdir(), `afk-companions-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`);
}

/**
 * The companions an agent killed outright left running (AFK-681): from a
 * `ps -axo pid=,args=` listing, the pids of this agent's pinned companion
 * serving a socket in this agent's directory. Matched on both, never on a
 * name alone, so another agent's companions and idb's own are left alone.
 */
export function strayCompanions(ps: string, bin: string, root: string): number[] {
  const pids: number[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s.*--grpc-domain-sock\s+(\S+)/.exec(line);
    if (m && m[2] === bin && path.dirname(m[3]) === root) pids.push(Number(m[1]));
  }
  return pids;
}

/** Stop what an earlier run of this agent left serving, before the hello says this one holds nothing: its companions and its Appiums. */
async function reapCompanions(): Promise<void> {
  const bin = path.join(AFK_HOME, "tools", `idb-companion-${IDB_COMPANION_VERSION}`, "idb_companion");
  const ps = await run("/bin/ps", ["-axo", "pid=,args="]).catch(() => "");
  const stray = [
    ...strayCompanions(ps, bin, companionRoot()).map((pid) => ({ pid, what: "companion" })),
    ...strayAppiums(ps, appiumScript()).map((pid) => ({ pid, what: "Appium" })),
  ];
  for (const { pid, what } of stray) {
    try {
      process.kill(pid, "SIGTERM");
      log(`stopped ${what} ${pid}, left by an earlier run`);
    } catch {
      // Gone already.
    }
  }
}

function startCompanion(bin: string, udid: string, set: string, socket: string, user?: string | null): Promise<ChildProcess> {
  // A lease user's socket is in its staging directory (AFK-1005), and pinned from there once it binds (AFK-2099).
  if (!user) {
    mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(socket), 0o700);
  }
  rmSync(socket, { force: true });
  const c = asUser(user, bin, ["--udid", udid, "--device-set-path", set, "--grpc-domain-sock", socket]);
  const child = spawn(c.file, c.args, { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let said = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`the simulator's companion did not start in ${COMPANION_UP_MS / 1000}s: ${said.slice(-400)}`));
    }, COMPANION_UP_MS);
    const listen = (d: Buffer) => {
      said += d.toString();
      if (/"grpc_port"|"grpc_path"/.test(said)) {
        clearTimeout(timer);
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        child.stdout?.resume();
        child.stderr?.resume();
        resolve(child);
      }
    };
    child.stdout?.on("data", listen);
    child.stderr?.on("data", listen);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the simulator's companion exited (${code}): ${said.slice(-400)}`));
    });
  });
}

/** A port nobody on this Mac's loopback holds just now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

/** How long Appium may take to say it is ready: a few seconds measured, a first start longer. */
const APPIUM_UP_MS = 120_000;

/**
 * Start Appium for one lease (AFK-695), on loopback and a port of its own,
 * every session it serves bound to that lease's device. afk reaches it only
 * through a tunnel, as it does the companion. A lease user's runs as that
 * user, from the pinned install in /opt/afk, through `lease-run` (AFK-1762).
 */
async function startAppium(
  udid: string,
  set: string,
  user?: string | null,
  fence?: (ports: { port: number; wda: number; mjpeg: number }) => Promise<void>,
  watch?: (text: string) => void,
): Promise<{ child: ChildProcess; port: number; wda: number; mjpeg: number }> {
  const tools = user ? leaseAppium() : await ensureAppium();
  const [port, wda, mjpeg] = [await freePort(), await freePort(), await freePort()];
  await fence?.({ port, wda, mjpeg });
  const caps = JSON.stringify(appiumCaps(udid, set, tools.wda, { wda, mjpeg }));
  const logFile = path.join(WORK, "logs", `appium-${udid}.log`);
  mkdirSync(path.dirname(logFile), { recursive: true });
  const out = createWriteStream(logFile, { flags: "a" });
  const c = user
    ? asUser(user, leaseRun(), ["appium", String(port), caps])
    : { file: process.execPath, args: [tools.script, "--address", "127.0.0.1", "--port", String(port), "--default-capabilities", caps] };
  const child = spawn(c.file, c.args, {
    env: user ? process.env : { ...process.env, APPIUM_HOME: tools.home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  if (watch) {
    // What it prints, with the end of the last chunk before it, so a line split across two is still read whole.
    let tail = "";
    const read = (b: Buffer) => {
      const text = tail + b.toString("utf8");
      watch(text);
      tail = text.slice(-300);
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
  }
  const deadline = Date.now() + APPIUM_UP_MS;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Appium exited (${child.exitCode}); its log is ${logFile}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) break;
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) {
      child.kill("SIGTERM");
      throw new Error(`Appium did not start in ${APPIUM_UP_MS / 1000}s; its log is ${logFile}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  log(`Appium ${APPIUM_VERSION} for ${udid} on 127.0.0.1:${port}${user ? `, as ${user}` : ""}`);
  return { child, port, wda, mjpeg };
}

/** This agent's pinned Appium's script: node runs it, and the reaper knows it by it. */
function appiumScript(home = path.join(AFK_HOME, "tools", `appium-${APPIUM_VERSION}`)): string {
  return path.join(home, "node_modules", "appium", "index.js");
}

let fetchingAppium: Promise<{ home: string; script: string; wda: string }> | null = null;

/**
 * afk's pinned Appium, its XCUITest driver and the WebDriverAgent it carries,
 * as setup-mac.sh installs them, installed and checked here if they are not:
 * an npm install of the two packages into their own APPIUM_HOME, and
 * Appium's own simulator build of WebDriverAgent, checked against its sum.
 */
function ensureAppium(): Promise<{ home: string; script: string; wda: string }> {
  const home = path.join(AFK_HOME, "tools", `appium-${APPIUM_VERSION}`);
  const tools = { home, script: appiumScript(home), wda: path.join(home, `wda-${WDA_VERSION}`, "WebDriverAgentRunner-Runner.app") };
  if (existsSync(tools.script) && existsSync(tools.wda)) return Promise.resolve(tools);
  return (fetchingAppium ??= (async () => {
    mkdirSync(home, { recursive: true });
    if (!existsSync(tools.script)) {
      writeFileSync(
        path.join(home, "package.json"),
        JSON.stringify({ name: "afk-appium", private: true, dependencies: { appium: APPIUM_VERSION, "appium-xcuitest-driver": APPIUM_XCUITEST_VERSION } }, null, 2),
      );
      const npm = path.join(path.dirname(process.execPath), "npm");
      await run(existsSync(npm) ? npm : "npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: home, timeout: 600_000 });
    }
    if (!existsSync(tools.wda)) {
      const url = `https://github.com/appium/WebDriverAgent/releases/download/v${WDA_VERSION}/WebDriverAgentRunner-Build-Sim-arm64.zip`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`could not fetch WebDriverAgent ${WDA_VERSION}: ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const sum = createHash("sha256").update(bytes).digest("hex");
      if (sum !== WDA_SHA256) throw new Error(`WebDriverAgent ${WDA_VERSION} failed its checksum (${sum})`);
      const dir = path.dirname(tools.wda);
      const staging = `${dir}.partial`;
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      writeFileSync(path.join(staging, "wda.zip"), bytes);
      await run("/usr/bin/ditto", ["-x", "-k", path.join(staging, "wda.zip"), staging]);
      rmSync(path.join(staging, "wda.zip"));
      rmSync(dir, { recursive: true, force: true });
      renameSync(staging, dir);
    }
    return tools;
  })().finally(() => {
    fetchingAppium = null;
  }));
}

/** `lease-run`, the host's setup's wrapper round /opt/afk/lease-run.mts, which the agent's sudoers line names (AFK-1762). */
function leaseRun(): string {
  const file = path.join(LEASE_TOOLS, "lease-run");
  if (!existsSync(file)) throw new Error(`${file} is missing: run scripts/setup-mac-host.sh`);
  return file;
}

/** The pinned Appium a lease user runs, and its WebDriverAgent, which the host's setup put in /opt/afk (AFK-1762). */
function leaseAppium(): { home: string; script: string; wda: string } {
  const home = path.join(LEASE_TOOLS, `appium-${APPIUM_VERSION}`);
  const tools = { home, script: appiumScript(home), wda: path.join(home, `wda-${WDA_VERSION}`, "WebDriverAgentRunner-Runner.app") };
  if (!existsSync(tools.script) || !existsSync(tools.wda)) throw new Error(`Appium ${APPIUM_VERSION} is missing from ${home}: run scripts/setup-mac-host.sh`);
  return tools;
}

/**
 * A lease user's simulator's web inspector, as a stream (AFK-1762): `lease-run
 * inspector` as that user connects to the socket its launchd_sim holds and
 * pipes it to its stdin and stdout, saying "connected" on stderr once it has.
 */
async function inspectorAs(user: string, udid: string): Promise<Duplex> {
  if (!UDID.test(udid)) throw new Error("that lease has no device");
  const c = asUser(user, leaseRun(), ["inspector", udid]);
  const child = spawn(c.file, c.args, { stdio: ["pipe", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    let said = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("the web inspector's relay did not connect in 15s"));
    }, 15_000);
    child.stderr!.on("data", (d: Buffer) => {
      said += d.toString();
      if (/^connected$/m.test(said)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(said.trim().slice(-300) || `the web inspector's relay exited (${code})`));
    });
  });
  child.stderr!.resume();
  const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
  // Whichever side ends, the relay goes with it.
  stream.on("close", () => child.kill("SIGTERM"));
  child.on("exit", () => stream.destroy());
  return stream;
}

/** The pinned companion a lease user runs, which the host's setup put where every user can read it (AFK-1005). */
function leaseTools(): { companion: string; simVideo: string } {
  const dir = path.join(LEASE_TOOLS, `idb-companion-${IDB_COMPANION_VERSION}`);
  const tools = { companion: path.join(dir, "idb_companion"), simVideo: path.join(dir, "sim-video") };
  if (!existsSync(tools.companion)) throw new Error(`${tools.companion} is missing: run scripts/setup-mac-host.sh`);
  return tools;
}

let fetchingTools: Promise<{ companion: string; simVideo: string }> | null = null;

/** afk's pinned idb-companion, as setup-mac.sh unpacks it, fetched and checked here if it is not. */
function ensureIdbTools(): Promise<{ companion: string; simVideo: string }> {
  const dir = path.join(AFK_HOME, "tools", `idb-companion-${IDB_COMPANION_VERSION}`);
  const tools = { companion: path.join(dir, "idb_companion"), simVideo: path.join(dir, "sim-video") };
  if (existsSync(tools.companion) && existsSync(tools.simVideo)) return Promise.resolve(tools);
  return (fetchingTools ??= (async () => {
    const res = await fetch(IDB_COMPANION_URL);
    if (!res.ok) throw new Error(`could not fetch idb-companion ${IDB_COMPANION_VERSION}: ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const sum = createHash("sha256").update(bytes).digest("hex");
    if (sum !== IDB_COMPANION_SHA256) throw new Error(`idb-companion ${IDB_COMPANION_VERSION} failed its checksum (${sum})`);
    const staging = `${dir}.partial`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    writeFileSync(path.join(staging, "idb-companion.tar.gz"), bytes);
    await run("/usr/bin/tar", ["-xzf", path.join(staging, "idb-companion.tar.gz"), "-C", staging]);
    rmSync(path.join(staging, "idb-companion.tar.gz"));
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
    return tools;
  })().finally(() => {
    fetchingTools = null;
  }));
}

/** The ffmpeg and sharp setup-mac-host.sh put in /opt/afk, root's, which a build user runs as its own (AFK-3651). */
function leaseComposeTools(): ComposeTools {
  const tools = { ffmpeg: path.join(LEASE_TOOLS, `ffmpeg-${FFMPEG_VERSION}`), sharp: path.join(LEASE_TOOLS, `sharp-${SHARP_VERSION}`) };
  if (!hasFfmpeg(tools.ffmpeg) || !existsSync(path.join(tools.sharp, "node_modules", "sharp"))) {
    throw new Error(`ffmpeg ${FFMPEG_VERSION}, its ffprobe or sharp ${SHARP_VERSION} is missing from ${LEASE_TOOLS}, which a recording is composed with: run scripts/setup-mac-host.sh`);
  }
  return tools;
}

/** What a VM's recording takes in on its mount: the host's /opt/afk copies where setup put them, else this agent's own, fetched where they aren't. */
async function composeToolsOnHost(): Promise<ComposeTools> {
  try {
    return leaseComposeTools();
  } catch {
    return await ensureComposeTools();
  }
}

/** A folder copied whole, a clone where the disk allows it. */
async function copyTree(from: string, to: string): Promise<void> {
  await run("/bin/cp", ["-cR", from, to]).catch(() => run("/bin/cp", ["-R", from, to]));
}

let fetchingCompose: Promise<ComposeTools> | null = null;

/** Whether a folder holds afk's ffmpeg and the ffprobe beside it. */
function hasFfmpeg(dir: string): boolean {
  return existsSync(path.join(dir, "ffmpeg")) && existsSync(path.join(dir, "ffprobe"));
}

/**
 * afk's pinned ffmpeg and sharp, as setup-mac-host.sh puts them in /opt/afk,
 * fetched into this agent's own tools where it has no helper (AFK-3651):
 * ffmpeg and its ffprobe each checked against its sum, sharp installed at afk's version, which
 * pins its own prebuilt binary.
 */
function ensureComposeTools(): Promise<ComposeTools> {
  const tools = { ffmpeg: path.join(AFK_HOME, "tools", `ffmpeg-${FFMPEG_VERSION}`), sharp: path.join(AFK_HOME, "tools", `sharp-${SHARP_VERSION}`) };
  if (hasFfmpeg(tools.ffmpeg) && existsSync(path.join(tools.sharp, "node_modules", "sharp"))) return Promise.resolve(tools);
  return (fetchingCompose ??= (async () => {
    if (!hasFfmpeg(tools.ffmpeg)) {
      const staging = `${tools.ffmpeg}.partial`;
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      for (const [name, url, pinned] of [["ffmpeg", FFMPEG_URL, FFMPEG_SHA256], ["ffprobe", FFPROBE_URL, FFPROBE_SHA256]]) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`could not fetch ${name} ${FFMPEG_VERSION}: ${res.status}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        const sum = createHash("sha256").update(bytes).digest("hex");
        if (sum !== pinned) throw new Error(`${name} ${FFMPEG_VERSION} failed its checksum (${sum})`);
        writeFileSync(path.join(staging, `${name}.zip`), bytes);
        await run("/usr/bin/ditto", ["-x", "-k", path.join(staging, `${name}.zip`), staging]);
        rmSync(path.join(staging, `${name}.zip`));
        if (!existsSync(path.join(staging, name))) throw new Error(`${name} ${FFMPEG_VERSION}'s zip holds no ${name}`);
      }
      rmSync(tools.ffmpeg, { recursive: true, force: true });
      renameSync(staging, tools.ffmpeg);
    }
    if (!existsSync(path.join(tools.sharp, "node_modules", "sharp"))) {
      const staging = `${tools.sharp}.partial`;
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      writeFileSync(path.join(staging, "package.json"), JSON.stringify({ name: "afk-sharp", private: true, dependencies: { sharp: SHARP_VERSION } }, null, 2));
      const npm = path.join(path.dirname(process.execPath), "npm");
      await run(existsSync(npm) ? npm : "npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: staging, timeout: 600_000 });
      rmSync(tools.sharp, { recursive: true, force: true });
      renameSync(staging, tools.sharp);
    }
    return tools;
  })().finally(() => {
    fetchingCompose = null;
  }));
}

async function main(): Promise<void> {
  const self = process.argv[1];
  const agent = new Agent(await readConfig(), self);
  log(`afk mac agent ${agent.version} for ${agent.cfg.coordinator}`);
  const quit = () => void agent.shutdown().finally(() => process.exit(0));
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  setInterval(() => void pruneSets(), 3_600_000).unref();
  await reapCompanions();
  await reapSigning();
  // On a Mac that declares the root helper, its lease users are taken up once it answers, now or at a later poll (AFK-2568).
  await agent.refreshHelpers(true);
  if (agent.helperDeclared() && !agent.leaseUsers) log(`builds and leases wait for the root helper: ${agent.siblings.helper && "problem" in agent.siblings.helper ? agent.siblings.helper.problem : "it has not answered"}`);
  await agent.openVms();
  await agent.loop();
}

if (process.argv[1] && path.basename(process.argv[1]) === "agent.mts" && !process.env.VITEST) {
  main().catch((e) => {
    log("the agent stopped:", (e as Error).message);
    process.exit(1);
  });
}
