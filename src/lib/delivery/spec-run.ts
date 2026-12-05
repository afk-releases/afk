import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { setPriority } from "node:os";
import path from "node:path";
import { clamped } from "../work-class";
import { commandEnv, tool } from "./exec";

/**
 * How the server runs one of afk's processes beside it (AFK-9501): the
 * release copy and the release-image scan (AFK-12416), each a script that
 * takes its spec on stdin and answers as `serveSpec` in spec-child.ts
 * says. A blob, a TLS record or a hash never reaches the server's thread.
 */

/** How far a script's process stands back from the server's thread: `nice` 10 off macOS, where `clamped` changes nothing. */
const NICE = 10;
/** The most of one of a script's lines the server keeps, and the most it holds while waiting for a line's end. */
const LINE_MAX = 2000;
const READ_MAX = 1 << 20;

/**
 * How the server starts a script: the hub image's bundle of
 * scripts/<name>.mts beside the server (`seed/<name>.mjs`), else that script
 * through tsx where the server runs from afk's tree, as a test or a server
 * of a Do's own does.
 */
export function scriptCommand(o: { name: string; what: string; heapMb: number }, cwd = process.cwd()): { command: string; args: string[] } {
  const heap = `--max-old-space-size=${o.heapMb}`;
  const bundle = path.join(/*turbopackIgnore: true*/ cwd, "seed", `${o.name}.mjs`);
  if (existsSync(/*turbopackIgnore: true*/ bundle)) return { command: process.execPath, args: [heap, bundle] };
  const script = path.join(/*turbopackIgnore: true*/ cwd, "scripts", `${o.name}.mts`);
  if (existsSync(/*turbopackIgnore: true*/ script)) return { command: process.execPath, args: [heap, "--import", "tsx", script] };
  throw new Error(`this afk has no ${o.what} to run: neither seed/${o.name}.mjs nor scripts/${o.name}.mts is in ${cwd}`);
}

/** Each whole line of a script's stdout as it comes, a line past READ_MAX unread rather than held whole. */
function lines(onLine: (line: string) => void): (c: string) => void {
  let out = "";
  return (c) => {
    out += c;
    for (let nl = out.indexOf("\n"); nl >= 0; nl = out.indexOf("\n")) {
      const line = out.slice(0, nl);
      out = out.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
    if (out.length > READ_MAX) out = "";
  };
}

/**
 * Run a script, clamped and at a lower priority, with `spec` on its stdin,
 * passing each of its log lines to `log`, and return what it answered under
 * `done`; its `failed` is thrown as it said it. The stdin stays open while
 * the server waits, so the script closes its port-forwards and exits as
 * soon as the server goes. `env` is added to the script's environment.
 */
export async function runSpec<T>(o: { command: { command: string; args: string[] }; spec: unknown; what: string; done: string; log: (line: string) => void; env?: Record<string, string> }): Promise<T> {
  const [cmd, argv] = clamped(o.command.command, o.command.args);
  // The environment `run` gives a delivery's commands, and the kubectl `tool` names, which a script's port-forwards run; then what the caller adds.
  const env: Record<string, string> = { ...(await commandEnv()), AFK_KUBECTL: tool("kubectl"), ...o.env };
  const child = spawn(cmd, argv, { cwd: process.cwd(), env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
  if (child.pid && process.platform !== "darwin") {
    try {
      setPriority(child.pid, NICE);
    } catch {
      // A priority it can't lower leaves the script at the server's: still off its thread.
    }
  }
  const said: { done?: T; failed?: string } = {};
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", lines((line) => heard(line, o.done, said, o.log)));
  let err = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => (err = (err + c).slice(-4000)));
  // A closed stdin is the script's word that the server went, so a write it can't take is the exit's to report.
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify(o.spec)}\n`);
  const code = await new Promise<number | string>((resolve) => {
    child.on("error", (e) => resolve(e.message));
    child.on("close", (c, signal) => resolve(c ?? signal ?? "no code"));
  });
  child.stdin.destroy();
  if (said.failed !== undefined) throw new Error(said.failed);
  if (code !== 0 || said.done === undefined) throw new Error(`the ${o.what}'s process ended ${code} without finishing: ${err.trim().split("\n").slice(-20).join("\n") || "it printed nothing"}`);
  return said.done;
}

/** One line of a script's stdout: a log line, its answer, or why it stopped; a line that isn't JSON is logged as it is. */
function heard<T>(line: string, done: string, said: { done?: T; failed?: string }, log: (line: string) => void): void {
  try {
    const m = JSON.parse(line) as Record<string, unknown>;
    if (typeof m.log === "string") log(m.log.slice(0, LINE_MAX));
    if (m[done] !== undefined) said.done = m[done] as T;
    if (typeof m.failed === "string") said.failed = m.failed.slice(0, LINE_MAX);
  } catch {
    log(line.slice(0, LINE_MAX));
  }
}
