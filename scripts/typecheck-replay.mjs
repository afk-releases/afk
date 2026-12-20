// A replay of afk's typecheck kept warm across landings (AFK-13247): for each
// case, build info written cold at a commit on main, then the check at a later
// commit started from that build info, against the same check cold there.
// Kept build info is sound only where every program's verdict and errors are
// the same both ways, so a raise of the checker runs it again first.
//
//   node scripts/typecheck-replay.mjs --work <clone> --out <dir> --checker <tsc> <cases.json>
//   node scripts/typecheck-replay.mjs --cases <landings.txt> --work <clone> [--behind N] > cases.json
//
// The second form writes the cases for a list of landed commits on main, one
// sha a line: each landing's base is the parent of its first commit, read by
// the `Afk-Todo` trailer the lander writes on every commit of a landing, and
// with --behind N a second case starts from the base N landings earlier, as a
// cell holding main's last kept copy may.
//
// A case is { name, base, head, hold?, tsconfig? }: `hold` lists paths kept as
// at the base in the head's tree (AFK-11819's shape, a test outside the diff),
// and `tsconfig` compilerOptions merged into the head's tsconfig.json. Every
// case runs one checker, `--checker`, whatever its commits pin, so a replay
// reads the checker it is for. Each step runs `next typegen` first, as `types`
// does, since a route's change rewrites .next/types. The work clone is
// checked out at each commit in turn and reinstalled where its lockfile
// differs, so give it a clone of its own. Each case's line in
// <out>/replay.jsonl gives every program's verdict, sorted errors and time
// warm and cold, and `differs`; the last line printed says how many differed.
// Plain Node with no dependencies, as scripts/typecheck.mjs is.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Where the app's programs keep their declarations and build info, as each tsconfig names it. */
export const CACHE = "node_modules/.cache/tsc";

/** The app's programs at a commit, from its own scripts/typecheck.mjs. */
export function programsOf(source) {
  const m = /app:\s*\[([^\]]*)\]/.exec(source);
  if (!m) throw new Error("typecheck-replay: scripts/typecheck.mjs names no app programs");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((g) => g[1]);
}

/** A program's errors, one a line as `--pretty false` prints them, sorted, so two runs compare whatever their order. */
export function errorsOf(out) {
  return out
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => /\berror TS\d+:/.test(l))
    .sort();
}

/** Whether a case's warm run reads otherwise than its cold one: any program's verdict or errors. */
export function differs(warm, cold) {
  const read = (runs) => JSON.stringify(runs.map((r) => [r.config, r.ok, r.errors]));
  return read(warm) !== read(cold);
}

/**
 * Each landing's base, from commits on main newest last as `git log --reverse
 * --format='%H %P <todo>'` gives them: the parent of the first of the run of
 * commits that share its `Afk-Todo` trailer and end at it.
 */
export function basesOf(commits, landed) {
  const at = new Map(commits.map((c, i) => [c.sha, i]));
  return landed.map((sha) => {
    let i = at.get(sha);
    if (i === undefined) throw new Error(`typecheck-replay: ${sha} is not on the log read`);
    while (sameLanding(commits, i)) i--;
    return { head: sha, base: commits[i].parent };
  });
}

/** Whether a commit's parent is a commit of the same landing: the one before it on main, with the same `Afk-Todo`. */
function sameLanding(commits, i) {
  const [before, at] = [commits[i - 1], commits[i]];
  if (!before?.todo || before.sha !== at.parent) return false;
  return before.todo === at.todo;
}

const git = (work, ...args) => execFileSync("git", ["-C", work, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });

/** The cases for a list of landed shas, with a case from N landings behind each base where `behind` asks. */
function casesFor(work, landed, behind) {
  const log = git(work, "log", "--first-parent", "--reverse", "--format=%H %P%x09%(trailers:key=Afk-Todo,valueonly,separator=%x2C)", "main");
  const commits = log
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [shas, todo] = l.split("\t");
      const [sha, parent] = shas.split(" ");
      return { sha, parent, todo: todo?.trim() || null };
    });
  const full = landed.map((s) => git(work, "rev-parse", s).trim());
  const bases = basesOf(commits, full);
  const cases = bases.map((b) => ({ name: `landing ${b.head.slice(0, 9)}`, base: b.base, head: b.head }));
  if (behind > 0) for (let i = behind; i < bases.length; i += behind) cases.push({ name: `landing ${bases[i].head.slice(0, 9)} from ${behind} behind`, base: bases[i - behind].base, head: bases[i].head });
  return cases;
}

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(`typecheck-replay: ${cmd} ${args.join(" ")} failed in ${cwd}\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

/** The tree at a commit, with `hold` as at `base` and `tsconfig` merged in, installed where its lockfile moved, and typegen run. */
function checkout(work, sha, { hold = [], base = null, tsconfig = null } = {}, state) {
  git(work, "checkout", "-q", "--force", "--detach", sha);
  git(work, "clean", "-qfdx", "-e", "node_modules", "-e", ".next");
  for (const p of hold) holdAtBase(work, base, p);
  if (tsconfig) mergeTsconfig(work, tsconfig);
  const lock = git(work, "rev-parse", `${sha}:pnpm-lock.yaml`).trim();
  if (lock !== state.lock) install(work, state.out);
  state.lock = lock;
  rmSync(path.join(work, ".next/types"), { recursive: true, force: true });
  sh("pnpm", ["exec", "next", "typegen"], work);
}

/** A path as at the base, or gone where the base has none. */
function holdAtBase(work, base, p) {
  if (git(work, "ls-tree", base, "--", p).trim()) git(work, "checkout", "-q", base, "--", p);
  else rmSync(path.join(work, p), { force: true });
}

/** compilerOptions merged into the tree's tsconfig.json. */
function mergeTsconfig(work, options) {
  const file = path.join(work, "tsconfig.json");
  const t = JSON.parse(readFileSync(file, "utf8"));
  t.compilerOptions = { ...t.compilerOptions, ...options };
  writeFileSync(file, `${JSON.stringify(t, null, 2)}\n`);
}

/** The lockfile's install, with the build info set aside, since the install keeps nothing under node_modules/.cache for certain. */
function install(work, out) {
  const aside = `${out}/aside`;
  rmSync(aside, { recursive: true, force: true });
  if (existsSync(path.join(work, CACHE))) cpSync(path.join(work, CACHE), aside, { recursive: true });
  sh("pnpm", ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"], work);
  // next.config.ts, which typegen loads, wants node-pty built, as setup's own step builds it.
  if (!existsSync(path.join(work, "node_modules/node-pty/build/Release/pty.node"))) sh("pnpm", ["rebuild", "node-pty"], work);
  rmSync(path.join(work, CACHE), { recursive: true, force: true });
  if (existsSync(aside)) cpSync(aside, path.join(work, CACHE), { recursive: true });
}

/** Each program checked in turn from whatever build info the clone holds. */
function check(work, checker) {
  const programs = programsOf(readFileSync(path.join(work, "scripts/typecheck.mjs"), "utf8"));
  return programs.map((config) => {
    const t = Date.now();
    const r = spawnSync(checker, ["-p", config, "--singleThreaded", "--pretty", "false"], { cwd: work, encoding: "utf8", maxBuffer: 256 << 20 });
    return { config, ok: r.status === 0, errors: errorsOf(`${r.stdout}${r.stderr}`), ms: Date.now() - t };
  });
}

/** Replay each case, writing a line each to <out>/replay.jsonl: the number that differed. */
function replay(cases, { work, out, checker }) {
  mkdirSync(out, { recursive: true });
  const state = { lock: null, out };
  const kept = path.join(out, "kept");
  let keptAt = null;
  let failed = 0;
  for (const c of cases) {
    if (keptAt !== c.base) {
      checkout(work, c.base, {}, state);
      rmSync(path.join(work, CACHE), { recursive: true, force: true });
      check(work, checker);
      rmSync(kept, { recursive: true, force: true });
      cpSync(path.join(work, CACHE), kept, { recursive: true });
      keptAt = c.base;
    }
    checkout(work, c.head, { hold: c.hold, base: c.base, tsconfig: c.tsconfig }, state);
    rmSync(path.join(work, CACHE), { recursive: true, force: true });
    cpSync(kept, path.join(work, CACHE), { recursive: true });
    const warm = check(work, checker);
    rmSync(path.join(work, CACHE), { recursive: true, force: true });
    const cold = check(work, checker);
    // Cold build info at a plain head is the next case's base where landings follow one another.
    if (!c.hold && !c.tsconfig) {
      rmSync(kept, { recursive: true, force: true });
      cpSync(path.join(work, CACHE), kept, { recursive: true });
      keptAt = c.head;
    }
    const d = differs(warm, cold);
    if (d) failed++;
    appendFileSync(path.join(out, "replay.jsonl"), `${JSON.stringify({ ...c, differs: d, warm, cold })}\n`);
    const errors = cold.reduce((n, p) => n + p.errors.length, 0);
    const ms = (r) => r.reduce((n, p) => n + p.ms, 0);
    console.log(`typecheck-replay: ${c.name}: ${d ? "DIFFERS" : "same"}, ${errors} errors cold, ${(ms(warm) / 1000).toFixed(1)} s warm against ${(ms(cold) / 1000).toFixed(1)} s cold`);
  }
  console.log(`typecheck-replay: ${cases.length} cases, ${failed} differed`);
  return failed;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const work = arg("--work");
  const list = arg("--cases");
  if (!work) {
    console.error("typecheck-replay: name --work, a clone of its own");
    process.exitCode = 2;
  } else if (list) {
    const landed = readFileSync(list, "utf8").split("\n").map((l) => l.trim().split(/\s+/)[0]).filter(Boolean);
    console.log(JSON.stringify(casesFor(work, landed, Number(arg("--behind") ?? 0)), null, 1));
  } else {
    const file = process.argv.at(-1);
    const out = arg("--out");
    const checker = arg("--checker");
    if (!out || !checker || !file?.endsWith(".json")) {
      console.error("typecheck-replay: name --out, --checker and a cases .json");
      process.exitCode = 2;
    } else process.exitCode = replay(JSON.parse(readFileSync(file, "utf8")), { work, out, checker }) > 0 ? 1 : 0;
  }
}
