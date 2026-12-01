import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { A11yPlace } from "./domain/delivery-chains";
import { clamped } from "./work-class";

/**
 * The accessibility clock's reader, in a process of its own beside the
 * server (AFK-9229). Every request a page makes in the read is paused
 * (`Fetch.enable`) until the reader lets it through, so a reader on the
 * server's thread made each request wait behind the server's own work, the
 * store's statements included on PGlite, and a copy holding the hub's order
 * read almost nothing within its 30 s a place. Here the reader, and the browser it
 * launches, answer on a thread of their own, and the server only serves.
 *
 * The process is scripts/a11y-read.mts, run through tsx from the checkout
 * the server was built from, since every server that runs this clock serves
 * a build from a directory other than the checkout's root (e2e/serve.sh's
 * `.next/standalone`, scripts/serve.sh's `$AFK_HOME/builds/<commit>`): each
 * names the script in {@link READER_ENV} before it moves there, and a dev
 * server run from the checkout finds it under its own `scripts/`. Where
 * there is none, or it ends without a read, the leg fails with why, so the
 * read never falls back onto the server's thread unseen.
 *
 * It runs `clamped`, as the board's heavy roots do, but at the server's own
 * priority: a reader that stood back would keep each paused request waiting
 * behind the server again.
 */

/** The variable each serve script sets to the checkout's reader script. */
export const READER_ENV = "AFK_A11Y_READER";
/** The reader's heap: it holds the axe source, a page's read at a time and the leg's findings. */
export const READER_HEAP_MB = 512;
/** The most of one of the reader's lines the server keeps, and the most it holds while waiting for a line's end. */
const LINE_MAX = 2000;
const READ_MAX = 64 << 20;

/** The reader's script, from `READER_ENV` or the checkout at `cwd`, or why there is none. */
export function readerScript(env: Record<string, string | undefined> = process.env, cwd = process.cwd()): string | { none: string } {
  const named = env[READER_ENV]?.trim();
  if (named) return existsSync(/*turbopackIgnore: true*/ named) ? named : { none: `${READER_ENV} names ${named}, which isn't there` };
  const own = path.join(/*turbopackIgnore: true*/ cwd, "scripts", "a11y-read.mts");
  if (existsSync(/*turbopackIgnore: true*/ own)) return own;
  return { none: `this server has no accessibility reader to run: ${READER_ENV} is unset and ${cwd} has no scripts/a11y-read.mts` };
}

/** How the server starts the reader's script: through tsx, from the checkout's root, where tsx resolves. */
export function readerCommand(script: string): { command: string; args: string[]; cwd: string } {
  return { command: process.execPath, args: [`--max-old-space-size=${READER_HEAP_MB}`, "--import", "tsx", script], cwd: path.dirname(path.dirname(script)) };
}

/** How the server starts the reader; a test stands it in. */
export const readerDeps = { script: () => readerScript(), command: readerCommand };

/**
 * `readPages` in the reader's process: the places' read, `R` being
 * `PagesRead` (`a11y-check.ts`, which hands it in, so nothing here reaches
 * back up), or a throw saying why there is none, which fails the leg as a
 * throw on the thread did. Each line the reader logs goes to `o.log`, and a
 * reader still running `o.stopMs` after it started is stopped.
 */
export async function readPagesApart<R>(origin: string, places: A11yPlace[], exe: string, o: { log: (line: string) => void; stopMs: number }): Promise<R> {
  const script = readerDeps.script();
  if (typeof script !== "string") throw new Error(script.none);
  const { command, args, cwd } = readerDeps.command(script);
  const [cmd, argv] = clamped(command, args);
  const child = spawn(cmd, argv, { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let read: R | null = null;
  let failed: string | null = null;
  let err = "";
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    out += c;
    for (let nl = out.indexOf("\n"); nl >= 0; nl = out.indexOf("\n")) {
      const line = out.slice(0, nl);
      out = out.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { read?: unknown; failed?: unknown };
        if (m.read && typeof m.read === "object") read = m.read as R;
        else if (typeof m.failed === "string") failed = m.failed.slice(0, LINE_MAX);
        // A line the reader's own log wrote as JSON.
        else o.log(line.slice(0, LINE_MAX));
      } catch {
        o.log(line.slice(0, LINE_MAX));
      }
    }
    // A line past what any read is long goes unread, rather than held whole.
    if (out.length > READ_MAX) out = "";
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => (err = (err + c).slice(-4000)));
  // A closed stdin is the reader's word that the server went, so a write it can't take is the exit's to report.
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ origin, places, exe })}\n`);
  const stop = setTimeout(() => child.kill("SIGTERM"), o.stopMs);
  const code = await new Promise<number | string>((resolve) => {
    child.on("error", (e) => resolve(e.message));
    child.on("close", (c, signal) => resolve(c ?? signal ?? "no code"));
  });
  clearTimeout(stop);
  child.stdin.destroy();
  if (failed !== null) throw new Error(failed);
  if (code !== 0 || read === null) throw new Error(`the accessibility reader's process ended ${code} without a read: ${err.trim().split("\n").slice(-20).join("\n") || "it printed nothing"}`);
  return read;
}
