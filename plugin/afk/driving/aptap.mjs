// aptap.mjs <out.wav> [<root pid> ...] — record the sound of this session's
// Playwright Chrome (or of the root pids given) into a WAV, until SIGINT or
// SIGTERM. Prints the tap's own lines, `first_sample_epoch_ms=<n>` among
// them: the WAV's t = 0, absent where nothing made a sound (the WAV is then
// empty and is left out of the clip).
//
// The tap is aptap.swift, compiled with swiftc on first use into
// AFK_HOME/bin/aptap-<source hash> and reused while the source is unchanged.
// With no pid given, the Chrome is found by walking up from this process to
// the nearest ancestor with a Chrome under it: the session's CLI, whose
// Playwright MCP launched it. So start this once the browser is open.
//
// Exit 3 is the missing System Audio Recording grant (see aptap.swift).
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [out, ...given] = process.argv.slice(2);
if (!out) {
  console.error("usage: aptap.mjs <out.wav> [<root pid> ...]");
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(here, "aptap.swift");

function binary() {
  const hash = createHash("sha256").update(fs.readFileSync(source)).digest("hex").slice(0, 12);
  const dir = path.join(process.env.AFK_HOME ?? path.join(os.homedir(), ".afk"), "bin");
  const bin = path.join(dir, `aptap-${hash}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.${process.pid}`;
  console.log(`building ${bin}`);
  // swiftc warns about the property pointers Core Audio's C API takes; only a failure is worth reading.
  try {
    execFileSync("swiftc", ["-O", "-o", tmp, source], { stdio: "pipe" });
  } catch (e) {
    throw new Error(String(e.stderr || e.message).trim());
  }
  fs.renameSync(tmp, bin);
  return bin;
}

/** The browser processes (not their helpers) under the nearest ancestor that has any. */
function sessionChrome() {
  const procs = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, comm]) => ({ pid: +pid, ppid: +ppid, comm }));
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const isBrowser = (p) => /\/(Google Chrome( for Testing)?|Chromium)$/.test(p.comm);
  const under = (pid) => {
    const found = [];
    const stack = [...(children.get(pid) ?? [])];
    while (stack.length) {
      const p = stack.pop();
      if (isBrowser(p)) found.push(p.pid);
      else stack.push(...(children.get(p.pid) ?? []));
    }
    return found;
  };
  let pid = process.ppid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    const found = under(pid);
    if (found.length) return found;
    pid = byPid.get(pid)?.ppid ?? 0;
  }
  return [];
}

const roots = given.length ? given : sessionChrome().map(String);
if (!roots.length) {
  console.error("aptap: no Playwright Chrome found under this session; open the browser first, then start the tap");
  process.exit(1);
}

let bin;
try {
  bin = binary();
} catch (e) {
  console.error(`aptap: could not build ${source} with swiftc: ${e.message}`);
  process.exit(1);
}

const child = spawn(bin, [path.resolve(out), ...roots], { stdio: "inherit" });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
