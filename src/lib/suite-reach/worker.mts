import os from "node:os";
import { parentPort, workerData } from "node:worker_threads";
import { graphsOf, wideningImports, type ReachLib } from "./read.ts";

/**
 * The worker a change Verify's ask reads suite reach in (AFK-14849), started
 * by `gate.ts` under `resourceLimits` and terminated at its bound. It is run
 * by Node's type stripping from the release's own tree, as the doc anchors
 * worker is, so `next.config.ts` traces it and what it imports into the
 * hub's build; `reach.mjs` ships with the plugin beside it.
 *
 * It takes the bare repo, the merge base, the head and the suite's file
 * times, reads both commits' graphs with git, each child bounded by
 * `timeoutMs`, and answers with the imports that widen, or with why it
 * couldn't read them. It runs at a lowered priority on Linux, where that
 * lowers this thread alone.
 */

const { git, base, head, times, timeoutMs } = workerData as { git: string; base: string; head: string; times: [string, number][]; timeoutMs: number };

// The reading yields the CPU to the server's own thread (Verification standard 2.20), as the doc anchors worker's does.
if (process.platform === "linux") {
  try {
    os.setPriority(10);
  } catch {
    // A container that refuses the change reads the graphs at the priority it has.
  }
}

/** reach.mjs, by its path: plain JavaScript under `plugin/`, which no layer names, so it is loaded by a computed path, as the suite's selection loads it. */
const REACH = new URL("../../../plugin/afk/skills/improve-codebase-architecture/reach.mjs", import.meta.url).href;

try {
  const lib = (await import(/* @vite-ignore */ REACH)) as ReachLib;
  const graphs = await graphsOf(lib, { git, timeoutMs }, { base, head });
  parentPort!.postMessage(wideningImports(lib, graphs, new Map(times)));
} catch (e) {
  parentPort!.postMessage({ failed: (e as Error).message });
}
