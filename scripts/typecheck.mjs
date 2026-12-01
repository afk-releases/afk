// afk's typecheck, for `pnpm typecheck` and the lander's `types` and
// `mac-types` checks (AFK-8638):
//
//   node scripts/typecheck.mjs app|mac
//
// It runs TypeScript 7's native checker, which `package.json` pins as the
// platform packages under optionalDependencies, so typescript 5.9.3 keeps
// the `tsc` bin and its JS API for Next's build, vitest and the scripts that
// load it. Each program runs as a process of its own, single-threaded, since
// the default four checkers took the app's peak from about 2.9 to 4.0 GiB.
//
// The app is four programs, which `tsconfig.lib.json` and the others extend
// from tsconfig.json, which stays the one Next, vite and the editor read:
// src/lib; the rest of the source, reading src/lib's declarations; the tests
// at src/lib's top level; every other test and e2e, with the modules only
// tests reach under src/lib, both reading the declarations of the two
// before. The tests are cut there because the two halves came to about 1.2
// GiB each, where src/lib's tests whole took 1.7. Each composite program
// writes its declarations and buildinfo under node_modules/.cache/tsc, so
// they run in this order, and every one runs whatever the one before
// reported, so a run shows each program's errors.
// They run with -p, never -b: build mode skips a program its buildinfo calls
// up to date, while -p reports again what the buildinfo kept, so a failed
// run fails again on an unchanged tree.
//
// A native checker has no heap to bound, so where it outgrows a pod it takes
// the pod with it, where tsc 5 failed alone at the heap scripts/tsc-heap.sh
// gave it (AFK-4665). In its place each program prints its resident peak
// (VmHWM in /proc, read every 100 ms, in MiB) on every landing, beside the
// checker's own "Memory used" and "Total time", so the next approach to a
// limit shows in the output first. The figures of each are in
// .afk/checks.yaml, on `types`.
// Plain Node with no dependencies, as scripts/build-carries.mjs is.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The programs of each typecheck, in the order they run. */
export const PROGRAMS = {
  app: ["tsconfig.lib.json", "tsconfig.src.json", "tsconfig.lib-tests.json", "tsconfig.tests.json"],
  mac: ["mac-agent/tsconfig.json"],
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The native checker of a platform under `root`, as TypeScript 7's own `getExePath` finds it. */
export function checker(root = ROOT, platform = process.platform, arch = process.arch) {
  const pkg = `@typescript/typescript-${platform}-${arch}`;
  try {
    return path.join(path.dirname(createRequire(path.join(root, "package.json")).resolve(`${pkg}/package.json`)), "lib", "tsc");
  } catch {
    throw new Error(`typecheck: ${pkg} is not installed, so this platform has no TypeScript 7 checker; package.json's optionalDependencies name each platform afk runs on`);
  }
}

/** A process's resident high-water mark in KiB, where Linux's /proc shows one. */
function residentPeak(pid) {
  try {
    return Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

/** One program's check: its output, whether it passed, and its resident peak in KiB (0 where unread). */
function run(exe, config, cwd) {
  return new Promise((resolve) => {
    const child = spawn(exe, ["-p", config, "--singleThreaded", "--extendedDiagnostics", "--pretty", "false"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let peak = 0;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const sample = setInterval(() => (peak = Math.max(peak, residentPeak(child.pid))), 100);
    child.on("error", (e) => {
      clearInterval(sample);
      resolve({ out: `${out}${e.message}\n`, ok: false, peak });
    });
    child.on("exit", (code, signal) => {
      clearInterval(sample);
      resolve({ out: signal ? `${out}typecheck: ${config} ended on ${signal}\n` : out, ok: code === 0, peak });
    });
  });
}

/** A line of --extendedDiagnostics' figures, such as `Check time: 1.8s`. */
const FIGURE = /^[A-Z][A-Za-z ]+:\s+[\d.]+[Ks]?$/;

/** What a program's run prints: its errors, then of the checker's figures its size and time alone. */
export function summary(config, { out, ok, peak }) {
  const kept = out.trimEnd().split("\n").filter((l) => !FIGURE.test(l) || /^(Files|Memory used|Total time):/.test(l));
  const resident = peak > 0 ? `a resident peak of ${Math.round(peak / 1024)} MiB` : "no resident peak read";
  return [...kept, `typecheck: ${config} ${ok ? "passed" : "failed"}, ${resident}`].join("\n");
}

/** Each of `configs` checked in turn by `exe` in `cwd`, every one whatever the one before reported: 0 where all passed, else 1. */
export async function typecheck(configs, { exe, cwd = ROOT, log = console.log }) {
  let failed = 0;
  for (const config of configs) {
    const result = await run(exe, config, cwd);
    log(summary(config, result));
    if (!result.ok) failed++;
  }
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configs = PROGRAMS[process.argv[2]];
  if (!configs) {
    console.error(`typecheck: name one of ${Object.keys(PROGRAMS).join(", ")}`);
    process.exitCode = 2;
  } else process.exitCode = await typecheck(configs, { exe: checker() });
}
