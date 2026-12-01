/**
 * The accessibility clock's reader, in a process of its own beside the
 * server (AFK-9229): `readPagesApart` in src/lib/a11y-reader.ts starts it
 * for each leg of a dev server's or a copy's read, so no request a page
 * makes waits on the server's thread. Nothing here is run by hand.
 *
 * stdin: one line of JSON, `{origin, places, exe}`, as `readPages` in
 * src/lib/a11y-check.ts takes them. The stdin stays open while the server
 * waits; its end means the server went, so the reader stops, and the
 * browser with it, whose pipe is this process's.
 *
 * stdout: what it logs, as afk's log writes it, then a line of JSON,
 * `{read}`, the leg's read, or `{failed}`, why there is none.
 */
import { readPages } from "../src/lib/a11y-check";

const HELP = `usage: a11y-read < {"origin": "...", "places": [...], "exe": "..."}

Reads each place on origin in the headless browser at exe, as afk's accessibility check does.
Started by afk's server, never by hand.`;

/** The last line, written out before the process ends, since a pipe off Linux takes writes asynchronously. */
const last = (m: Record<string, unknown>, code: number) => process.stdout.write(`${JSON.stringify(m)}\n`, () => process.exit(code));

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(HELP);
    return;
  }
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));
  process.stdin.setEncoding("utf8");
  let buf = "";
  let started = false;
  process.stdin.on("data", (c: string) => {
    if (started) return;
    buf += c;
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    started = true;
    let spec: { origin: string; places: Parameters<typeof readPages>[1]; exe: string };
    try {
      spec = JSON.parse(buf.slice(0, nl));
    } catch (e) {
      last({ failed: `the accessibility reader was handed nothing it could read: ${(e as Error).message}` }, 2);
      return;
    }
    readPages(spec.origin, spec.places, spec.exe).then(
      (read) => last({ read }, 0),
      (e: unknown) => last({ failed: e instanceof Error ? e.message : String(e) }, 1),
    );
  });
  // The server's end of the pipe closing is the server gone: nothing waits for the read any more.
  process.stdin.on("end", () => process.exit(started ? 1 : 2));
}

await main();
