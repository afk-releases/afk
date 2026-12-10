import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * `helm template` for the chart tests, run once for each distinct render in a
 * test file (AFK-13616). Many files render the same chart with the same values
 * again for each case that reads it; vitest runs each file in a module graph
 * of its own, so this map lasts one file.
 *
 * The key is the arguments with each file or directory an argument names, a
 * `--set-file key=path`'s file among them, read as its content: a chart
 * copied to a new temporary directory renders once, and a chart or values
 * file changed in place renders again. Only a render that ran to an exit
 * status is kept, a refusal with its status and stderr; one helm couldn't
 * start or a signal ended is thrown as execFileSync throws it, and not kept.
 */

export type HelmOptions = { cwd?: string; env?: NodeJS.ProcessEnv };
/** What a render ended with, as spawnSync gives it. */
export type HelmRender = { status: number; stdout: string; stderr: string };

const renders = new Map<string, HelmRender>();

/** helm's stdout, as `execFileSync("helm", args, { encoding: "utf8" })` returns it, throwing what it throws where helm refuses. */
export function helmTemplate(args: string[], opts: HelmOptions = {}): string {
  const r = helmRun(args, opts);
  if (r.status === 0) return r.stdout;
  // execFileSync's own error: its message, and what the process gave.
  const err = new Error(`Command failed: ${["helm", ...args].join(" ")}${r.stderr ? `\n${r.stderr}` : ""}`);
  throw Object.assign(err, { status: r.status, signal: null, output: [null, r.stdout, r.stderr], stdout: r.stdout, stderr: r.stderr });
}

/** The render's exit status, stdout and stderr, as `spawnSync("helm", args, { encoding: "utf8" })` gives them. */
export function helmRun(args: string[], opts: HelmOptions = {}): HelmRender {
  const key = keyOf(args, opts);
  const kept = renders.get(key);
  if (kept) return { ...kept };
  const r = spawnSync("helm", args, { encoding: "utf8", cwd: opts.cwd, env: opts.env, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw Object.assign(r.error, { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr });
  if (r.status === null) throw Object.assign(new Error(`Command failed: ${["helm", ...args].join(" ")}\nhelm ended on ${r.signal}`), { status: null, signal: r.signal, stdout: r.stdout, stderr: r.stderr });
  const render = { status: r.status, stdout: r.stdout, stderr: r.stderr };
  renders.set(key, render);
  return { ...render };
}

/** The arguments with each path an argument names read as its content, beside the directory and environment helm runs in. */
function keyOf(args: string[], opts: HelmOptions): string {
  const cwd = opts.cwd ?? process.cwd();
  const read = (arg: string) => {
    if (!arg.includes("/")) return arg;
    const full = path.resolve(cwd, arg);
    return existsSync(full) ? `@${contentOf(full)}` : arg;
  };
  const parts = args.map((arg, i) => {
    if (args[i - 1] === "--set-file") return arg.split(",").map((pair) => {
      const eq = pair.indexOf("=");
      return eq < 0 ? pair : `${pair.slice(0, eq)}=${read(pair.slice(eq + 1))}`;
    }).join(",");
    return read(arg);
  });
  return JSON.stringify([parts, cwd, opts.env ?? null]);
}

/** A sha256 of a file's bytes, or of a directory's files by their names under it and their bytes, symlinks followed as helm follows them; helm reads no empty directory, so none counts. */
function contentOf(full: string): string {
  const hash = createHash("sha256");
  const walk = (at: string, rel: string) => {
    if (statSync(at).isDirectory()) {
      for (const name of readdirSync(at).sort()) walk(path.join(at, name), rel ? `${rel}/${name}` : name);
    } else {
      hash.update(`f\0${rel}\0`);
      const bytes = readFileSync(at);
      hash.update(`${bytes.length}\0`);
      hash.update(bytes);
    }
  };
  walk(full, "");
  return hash.digest("hex");
}
