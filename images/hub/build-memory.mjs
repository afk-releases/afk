// A build step's memory, logged while it runs (AFK-4216). It runs the command
// it is given (the hub image's `pnpm build`), passes its output and exit code
// through, and every AFK_BUILD_MEMORY_SECONDS (10) writes one
// `afk build memory:` line, then one `afk build memory peak:` line at the end,
// so a build the kernel kills leaves its last reading and one that passes
// leaves its peak. AFK_BUILD_MEMORY_SAMPLE_SECONDS reads it more often than
// it prints, for the peak line alone (afk's e2e build samples each second
// and prints every 30 s, AFK-5268); unset, it reads as often as it prints.
// AFK_BUILD_MEMORY_PEAK_FILE names a file it also writes the peak line to,
// so a run whose output outlasts the build can print it again at its end
// (e2e/serve.sh and e2e/build-peak.ts, AFK-13041); a failed write is let go.
// Each reading has:
// - the cgroup the step sees, memory.current and anon from memory.stat. Under
//   BuildKit run rootless with no process sandbox that is the BuildKit
//   container's own, so it counts any build beside this one, and memory.peak
//   is the container's lifetime high: the peak line names it only where it
//   rose during this step. current counts page cache the kernel reclaims
//   before it kills; anon does not.
// - the RSS of the command's own process tree, the largest process named:
//   this build's alone.
// - the RSS of every other process the step can see (all of buildkitd's
//   without a process sandbox), the largest named: whether another build ran
//   beside it. The peak line also gives the two together at most, the
//   nearest to the container's own where the step reads no cgroup, as on
//   Dev Squad's fenced BuildKit.
// Each address space counts once (AFK-4436): a child that hasn't exec'd since
// it was spawned reads its parent's memory as its own VmRSS, which once
// doubled a reading (12.67 GiB under a 10Gi limit). A vfork or CLONE_VM child
// shares its parent's mm, and a fork child holds a copy of it (dup_mm) until
// exec, so either has its parent's cmdline and its parent's layout in
// /proc/<pid>/stat (startcode, endcode, startstack, start_data to env_end).
// exec builds a new mm, which ASLR and the new argv move. Such a child is
// left out, and counted in each reading. Where the kernel zeroes the layout
// (a process the step may not ptrace), cmdline alone decides. Each reading
// also gives RssFile and RssShmem, which every process mapping them counts.
// Plain Node with no dependencies, since it runs before anything is built.
// The hub's code and the cell agent keep the peak lines ahead of every tail
// they cut a build's log to (src/lib/build-memory.ts).
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MARK = "afk build memory";
const EVERY = Math.max(1, Number(process.env.AFK_BUILD_MEMORY_SECONDS) || 10) * 1000;
const SAMPLE = Math.min(EVERY, Math.max(1, Number(process.env.AFK_BUILD_MEMORY_SAMPLE_SECONDS) || EVERY / 1000) * 1000);
const PAGE_DATA = /Collecting page data/;
const AFTER_PAGE_DATA = /Generating static pages|Collecting build traces|Finalizing page optimization|Route \(app\)/;

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const bytes = (s) => (s === null || s.trim() === "max" || s.trim() === "" ? null : Number(s.trim()));
const gib = (n) => `${(n / 2 ** 30).toFixed(2)} GiB`;

/** The cgroup this step sees: v2's files, else v1's. */
function cgroup() {
  const v2 = bytes(read("/sys/fs/cgroup/memory.current"));
  if (v2 !== null) {
    const anon = /^anon (\d+)$/m.exec(read("/sys/fs/cgroup/memory.stat") ?? "")?.[1];
    return { current: v2, anon: anon ? Number(anon) : null, peak: bytes(read("/sys/fs/cgroup/memory.peak")) };
  }
  const v1 = bytes(read("/sys/fs/cgroup/memory/memory.usage_in_bytes"));
  if (v1 === null) return null;
  const rss = /^total_rss (\d+)$/m.exec(read("/sys/fs/cgroup/memory/memory.stat") ?? "")?.[1];
  return { current: v1, anon: rss ? Number(rss) : null, peak: bytes(read("/sys/fs/cgroup/memory/memory.max_usage_in_bytes")) };
}

/** A process's layout from /proc/<pid>/stat, read from its mm, or null where the kernel zeroes it. */
function layoutOf(stat) {
  if (!stat) return null;
  // Fields from the third on, after the command name, which may hold spaces and parentheses.
  const f = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  // startcode, endcode, startstack (26 to 28) and start_data to env_end (45 to 51).
  const fields = [...f.slice(23, 26), ...f.slice(42, 49)];
  // Unreadable, the kernel gives startcode and endcode as 1 and the rest as 0.
  return fields.length === 10 && fields.slice(2).some((v) => v !== "0") ? fields.join(" ") : null;
}

/** Every process under `proc`: its parent, its RSS, what of it is file and shmem, its cmdline, layout and a short name. */
export function processes(proc = "/proc") {
  const out = new Map();
  for (const d of readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    const status = read(`${proc}/${d}/status`);
    if (!status) continue;
    const kb = (field) => Number(new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0) * 1024;
    const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1] ?? 0);
    const cmdline = read(`${proc}/${d}/cmdline`) ?? "";
    const argv = cmdline.split("\0").filter(Boolean);
    const name = (argv.length ? argv.map((a) => a.split("/").pop()).join(" ") : (/^Name:\s+(.*)$/m.exec(status)?.[1] ?? d)).replace(/\s+/g, " ").slice(0, 60);
    out.set(Number(d), { ppid, rss: kb("VmRSS"), shared: kb("RssFile") + kb("RssShmem"), cmdline, layout: layoutOf(read(`${proc}/${d}/stat`)), name });
  }
  return out;
}

/**
 * Whether a process holds its parent's address space: spawned and not yet
 * exec'd, so its cmdline and layout are its parent's (cmdline alone where the
 * layout is unreadable).
 */
function parentsOwn(p, all) {
  const parent = all.get(p.ppid);
  if (!parent || !p.cmdline || p.cmdline !== parent.cmdline) return false;
  return p.layout === null || parent.layout === null || p.layout === parent.layout;
}

/** The RSS of the build's tree from `root` and of the rest beside it, less `self`, each address space once, each with its largest. */
export function split(all, root, self = process.pid) {
  const tree = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, p] of all) if (!tree.has(pid) && tree.has(p.ppid)) (tree.add(pid), (grew = true));
  }
  const sum = (pick) => {
    let total = 0, shared = 0, count = 0, leftOut = 0, unread = 0, largest = null;
    for (const [pid, p] of all) {
      if (!pick(pid)) continue;
      if (p.layout === null) unread += 1;
      if (parentsOwn(p, all)) {
        leftOut += 1;
        continue;
      }
      total += p.rss;
      shared += p.shared;
      count += 1;
      if (!largest || p.rss > largest.rss) largest = p;
    }
    return { total, shared, count, leftOut, unread, largest };
  };
  return { build: sum((pid) => tree.has(pid)), beside: sum((pid) => !tree.has(pid) && pid !== self) };
}

const describe = (s) =>
  `${gib(s.total)} in ${s.count} processes${s.largest ? ` (largest ${gib(s.largest.rss)}: ${s.largest.name})` : ""}, file and shmem ${gib(s.shared)}${s.leftOut ? `, ${s.leftOut} left out holding a parent's memory` : ""}${s.unread ? `, ${s.unread} with layout unread` : ""}`;
const clock = (ms) => `${Math.floor(ms / 60_000)}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}s`;

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    console.error("usage: node build-memory.mjs <command> [args...]");
    process.exit(2);
  }
  const started = Date.now();
  const atStart = cgroup();
  let phase = "starting";
  let pageData = { from: null, to: null };
  const peak = { build: null, beside: null, together: null, current: null, anon: null };
  // The most processes in one reading left out holding a parent's memory, and with their layout unread.
  const seen = { leftOut: 0, unread: 0, unreadBeside: 0 };

  const child = spawn(cmd, args, { stdio: ["inherit", "pipe", "pipe"] });
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    let rest = "";
    from.on("data", (chunk) => {
      to.write(chunk);
      const lines = (rest + chunk.toString()).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (PAGE_DATA.test(line) && pageData.from === null) ((pageData.from = Date.now()), (phase = "page data"));
        else if (AFTER_PAGE_DATA.test(line) && pageData.from !== null && pageData.to === null) ((pageData.to = Date.now()), (phase = "after page data"));
        else if (/Compil|Creating an optimized/.test(line) && pageData.from === null) phase = "compiling";
        else if (/Running TypeScript|Checking validity of types/.test(line)) phase = "type check";
      }
    });
  }

  let printed = null;
  function sample() {
    const at = Date.now() - started;
    const cg = cgroup();
    const { build, beside } = split(processes(), child.pid);
    const keep = (key, value, extra = {}) => {
      if (value !== null && (!peak[key] || value > peak[key].value)) peak[key] = { value, at, phase, ...extra };
    };
    keep("build", build.total, { largest: build.largest, shared: build.shared });
    seen.leftOut = Math.max(seen.leftOut, build.leftOut + beside.leftOut);
    seen.unread = Math.max(seen.unread, build.unread);
    seen.unreadBeside = Math.max(seen.unreadBeside, beside.unread);
    keep("beside", beside.total, { largest: beside.largest });
    // Where no cgroup is readable (Dev Squad's fenced BuildKit), the two together are the nearest to the container's own.
    keep("together", build.total + beside.total);
    if (cg) (keep("current", cg.current), keep("anon", cg.anon));
    if (printed !== null && at - printed < EVERY - SAMPLE / 2) return;
    printed = at;
    const cgLine = cg ? `cgroup ${gib(cg.current)}${cg.anon !== null ? ` (anon ${gib(cg.anon)})` : ""}` : "no cgroup readable";
    console.log(`${MARK}: ${clock(at)} ${phase}: ${cgLine}; build ${describe(build)}; beside it ${describe(beside)}`);
  }

  const timer = setInterval(sample, SAMPLE);
  sample();

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));

  child.on("close", (code, signal) => {
    clearInterval(timer);
    const at = Date.now() - started;
    const atEnd = cgroup();
    const show = (p, what) => (p ? `${what} ${gib(p.value)} at ${clock(p.at)} (${p.phase})${p.largest ? `, largest ${gib(p.largest.rss)}: ${p.largest.name}` : ""}` : `${what} unread`);
    const parts = [
      show(peak.build, "build"),
      show(peak.beside, "beside it at most"),
      show(peak.together, "the two together at most"),
      peak.current ? `cgroup at most ${gib(peak.current.value)}${peak.anon ? `, anon at most ${gib(peak.anon.value)} at ${clock(peak.anon.at)} (${peak.anon.phase})` : ""}` : "no cgroup readable",
    ];
    if (atStart?.peak != null && atEnd?.peak != null) parts.push(atEnd.peak > atStart.peak ? `memory.peak rose to ${gib(atEnd.peak)}` : `memory.peak stayed at ${gib(atEnd.peak)}, set before this step`);
    if (pageData.from !== null) parts.push(`page data took ${clock((pageData.to ?? Date.now()) - pageData.from)}${pageData.to === null ? " and never ended" : ""}`);
    parts.push(`${[cmd, ...args].join(" ").slice(0, 60)} ${signal ? `ended by ${signal}` : `exited ${code}`} after ${clock(at)}`);
    // After the parts above, which rule 1.2.6 of the Verification standard reads by their words.
    if (peak.build) parts.push(`file and shmem ${gib(peak.build.shared)} at the build's peak`);
    const limit = bytes(read("/sys/fs/cgroup/memory.max"));
    if (limit !== null) parts.push(`memory.max ${gib(limit)}`);
    parts.push(`at most ${seen.leftOut} left out in a reading holding a parent's memory, with layout unread ${seen.unread} in the build and ${seen.unreadBeside} beside it`);
    parts.push(`randomize_va_space ${read("/proc/sys/kernel/randomize_va_space")?.trim() ?? "unread"}`);
    const line = `${MARK} peak: ${parts.join("; ")}`;
    console.log(line);
    keepPeakLine(line, process.env.AFK_BUILD_MEMORY_PEAK_FILE);
    process.exit(code ?? 1);
  });
}

/** Writes the peak line to `file` too, where one is named; the line is in the output already, so a failed write is let go. */
function keepPeakLine(line, file) {
  if (!file) return;
  try {
    writeFileSync(file, `${line}\n`);
  } catch {
    // The build's exit stays its own.
  }
}

// Run as the step's wrapper; imported, only the counting above (its test).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
