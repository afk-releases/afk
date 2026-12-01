// What a build carries, checked as it builds (AFK-3758). It runs the command
// it is given (`next build`), passes its output and exit code through, and
// once the build passes reads it for the two marks of a whole-project trace:
// - a "Dynamic filesystem access" warning, which Turbopack prints for an fs
//   call on a path it can't read, and which traces every file in the repo;
// - a repo file in .next/standalone that no `outputFileTracingIncludes` glob
//   names, which is how the silent kind shows: a path whose computed part
//   Turbopack reads as a pattern over the project (AFK-1416).
// Either fails the build. A release that carried `.git`, `src/` and `docs/`
// went unseen from about 25 Oct to 10 Nov 2026 while builds passed quietly.
// The globs are the ones Next built with, from .next/required-server-files.json,
// so next.config.ts stays the only list.
// A build that fails ends with its first type error again, since the
// warnings' import traces would otherwise push it out of a copy's tail
// (AFK-6086).
// Its verdict is the last thing it prints, in a few lines, since a failed
// copy shows only its last 30 (`report` in src/lib/environments/copies.ts).
// Plain Node with no dependencies, as images/hub/build-memory.mjs is.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARK = "afk build carries";
const DOC = "the document Releasing afk › What a build carries";
const DYNAMIC = /Dynamic filesystem access/;
// What Next writes at the standalone's top level besides the traced files.
const NEXT_OWN = new Set(["server.js", "package.json"]);
const NEXT_OWN_DIRS = new Set(["node_modules", ".next"]);

// eslint-disable-next-line no-control-regex
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Each "Dynamic filesystem access" warning in a build's output, by the file and line its header gives. */
export function dynamicWarnings(output) {
  const found = [];
  let at = null;
  for (const line of plain(output).split("\n")) {
    // The issue's header, unindented: its import traces below it are indented.
    const header = /^(\.\/\S+?)(?::(\d+):\d+)?$/.exec(line.trimEnd());
    if (header) at = header[2] ? `${header[1].slice(2)}:${header[2]}` : header[1].slice(2);
    if (DYNAMIC.test(line)) {
      found.push(at ?? "a file the build didn't name");
      at = null;
    }
  }
  return found;
}

/** A glob as next.config.ts writes one (`./plugin/**`, `./runner/*.{mts,mjs}`), as a RegExp over a path relative to the project, dotfiles included. */
export function globRegExp(glob) {
  let src = "";
  const g = glob.replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      src += g[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += g[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") src += "[^/]*";
    else if (c === "?") src += "[^/]";
    else if (c === "{") src += "(?:";
    else if (c === "}") src += ")";
    else if (c === ",") src += "|";
    else src += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${src}$`);
}

/** The standalone's files, relative to it, that neither Next writes itself nor any glob names. */
export function strays(files, globs) {
  const patterns = globs.map(globRegExp);
  return files.filter((file) => {
    const [top] = file.split("/");
    if (NEXT_OWN.has(file) || NEXT_OWN_DIRS.has(top)) return false;
    return !patterns.some((p) => p.test(file));
  });
}

/** A failed build's first type error, its header and the lines under it. */
export function firstTypeError(output) {
  const lines = plain(output).split("\n");
  const at = lines.findIndex((l) => /Type error:/.test(l));
  if (at < 0) return null;
  const from = at > 0 && /^\.\/\S+:\d+:\d+$/.test(lines[at - 1].trim()) ? at - 1 : at;
  const block = [];
  for (const line of lines.slice(from, from + 12)) {
    if (block.length > 1 && line.trim() === "") break;
    block.push(line);
  }
  return block.join("\n");
}

/** The verdict's lines, or none where the build carries only what it should. */
export function verdict(warnings, stray, few = 5) {
  const out = [];
  if (warnings.length) {
    out.push(`${MARK}: ${warnings.length} "Dynamic filesystem access" warning${warnings.length === 1 ? "" : "s"}, each tracing the whole repo into the build:`);
    // Every one, on one line: each is short, and each is a marker to add.
    out.push(`  ${[...new Set(warnings)].join(", ")}`);
  }
  if (stray.length) {
    const tops = [...new Set(stray.map((f) => f.split("/")[0]))];
    out.push(`${MARK}: ${stray.length} repo file${stray.length === 1 ? "" : "s"} in .next/standalone that no outputFileTracingIncludes glob names, under ${tops.slice(0, 8).join(", ")}${tops.length > 8 ? ", …" : ""}:`);
    out.push(`  ${stray.slice(0, few).join(", ")}${stray.length > few ? `, and ${stray.length - few} more` : ""}`);
  }
  if (out.length) {
    out.push(`${MARK}: mark each path built at runtime /*turbopackIgnore: true*/ in its path.join or fs call, or name a file the server reads in next.config.ts's outputFileTracingIncludes (${DOC}).`);
  }
  return out;
}

/** Every file under `dir`, relative to it. */
function filesUnder(dir, rel = "") {
  const out = [];
  for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (!rel && NEXT_OWN_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) out.push(...filesUnder(dir, name));
    else out.push(name);
  }
  return out;
}

/** The globs Next built with: every route's, from the config it wrote beside the build. */
function tracingGlobs(distDir) {
  const file = path.join(distDir, "required-server-files.json");
  const config = JSON.parse(readFileSync(file, "utf8")).config ?? {};
  const includes = config.outputFileTracingIncludes;
  if (!includes || typeof includes !== "object") throw new Error(`${file} names no outputFileTracingIncludes`);
  return Object.values(includes).flat();
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    console.error("usage: node scripts/build-carries.mjs <command> [args...]");
    process.exit(2);
  }
  let output = "";
  const child = spawn(cmd, args, { stdio: ["inherit", "pipe", "pipe"] });
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    from.on("data", (chunk) => {
      to.write(chunk);
      output += chunk.toString();
    });
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("close", (code, signal) => {
    if (code !== 0) {
      const typeError = firstTypeError(output);
      if (typeError) console.error(`\n${MARK}: the build failed on its first type error:\n${typeError}`);
      process.exit(code ?? 1);
    }
    const distDir = ".next";
    const standalone = path.join(distDir, "standalone");
    let lines;
    try {
      lines = verdict(dynamicWarnings(output), existsSync(standalone) ? strays(filesUnder(standalone), tracingGlobs(distDir)) : []);
    } catch (e) {
      lines = [`${MARK}: couldn't read what the build carries: ${e instanceof Error ? e.message : String(e)}`];
    }
    if (lines.length) {
      console.error(`\n${lines.join("\n")}`);
      process.exit(1);
    }
    console.log(`${MARK}: only what next.config.ts names, and no "Dynamic filesystem access" warning`);
    process.exit(0);
  });
}

// Run as the build's wrapper; imported, only the reading above (its test).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
