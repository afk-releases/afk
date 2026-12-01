import { closeForwards } from "./zot-copy";

/**
 * How a process of afk's own beside the server takes its work and answers
 * (AFK-9501, AFK-12416): the release copy's and the release-image scan's.
 * stdin carries one line of JSON, the spec; stdout a line of JSON for each
 * line of the log (`{log}`), then `{<done>: …}` with what `run` returned,
 * or `{failed}`, why it stopped. The stdin stays open while the server
 * waits, so its end means the server went, and the process closes its
 * port-forwards and exits. It imports nothing of afk's store.
 */
export function serveSpec<T>(o: { help: string; what: string; done: string; run: (spec: T, log: (line: string) => void) => Promise<unknown> }): void {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(`${o.help}\n`);
    return;
  }
  process.on("SIGTERM", () => end(143));
  process.on("SIGINT", () => end(130));
  process.stdin.setEncoding("utf8");
  let buf = "";
  let started = false;
  process.stdin.on("data", (c: string) => {
    if (started) return;
    buf += c;
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    started = true;
    let spec: T;
    try {
      spec = JSON.parse(buf.slice(0, nl)) as T;
    } catch (e) {
      last({ failed: `${o.what} was handed no spec it could read: ${(e as Error).message}` }, 2);
      return;
    }
    o.run(spec, (line) => say({ log: line })).then(
      (out) => last({ [o.done]: out }, 0),
      (e: unknown) => last({ failed: e instanceof Error ? e.message : String(e) }, 1),
    );
  });
  // The server's end of the pipe closing is the server gone: nothing waits for the work any more.
  process.stdin.on("end", () => end(started ? 1 : 2));
}

const say = (m: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(m)}\n`);
/** The last line, written out before the process ends, since a pipe off Linux takes writes asynchronously. */
const last = (m: Record<string, unknown>, code: number) => process.stdout.write(`${JSON.stringify(m)}\n`, () => end(code));

/** Ends the process where the server went or asked it to: no port-forward outlives it. */
function end(code: number): never {
  closeForwards();
  process.exit(code);
}
