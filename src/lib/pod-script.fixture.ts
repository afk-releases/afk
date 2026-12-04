import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { connect } from "node:net";

/**
 * Runs a pod's script in `sh` as a session of its own and, once the script exits, ends every process left in its
 * group, so the copy a script backgrounds and never ends, such as podReplayRun's stand-in, dies before the test
 * returns (AFK-12978). The outer `sh` runs the script in an inner one, so a trap the script sets is its own; it
 * signals the group only where it leads one, so a run that didn't get a session of its own never signals the
 * group of whatever ran the test. Answers with the script's own exit and its standard output.
 */
export function runPodScript(script: string, cwd: string): { code: number; out: string } {
  const reaped = `sh -c "$1"; code=$?; [ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ] && { trap '' TERM; kill 0; }; exit "$code"`;
  // Node passes `detached` to the sync spawns as to spawn, though its types name it on spawn's options alone.
  const options: ExecFileSyncOptionsWithStringEncoding & { detached: boolean } = { cwd, encoding: "utf8", timeout: 60_000, detached: true };
  try {
    return { code: 0, out: execFileSync("sh", ["-c", reaped, "pod", script], options) };
  } catch (e) {
    const x = e as { status: number; stdout: string };
    return { code: x.status, out: x.stdout };
  }
}

/** Whether nothing serves on 127.0.0.1 at `port` within `withinMs`, asking every 20 ms: a signalled server lets its port go a moment after its signal. */
export async function servesNothing(port: number, withinMs = 2_000): Promise<boolean> {
  const refused = () =>
    new Promise<boolean>((resolve) => {
      const s = connect(port, "127.0.0.1");
      s.once("connect", () => (s.destroy(), resolve(false)));
      s.once("error", () => resolve(true));
    });
  const until = Date.now() + withinMs;
  for (;;) {
    if (await refused()) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
}
