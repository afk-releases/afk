import os from "node:os";
import { parentPort, workerData } from "node:worker_threads";
import { anchorFindings } from "./read.ts";
import type { Finding } from "./report.ts";

/**
 * The worker a change Verify's ask reads doc anchors in (AFK-12957), started
 * by `gate.ts` under `resourceLimits` and terminated at its bound. It is run
 * by Node's type stripping from the release's own tree, as the wiki
 * attachment worker is, so `next.config.ts` traces it and what it imports
 * into the hub's build.
 *
 * It takes each changed file's text at the base and at the head, read by the
 * server, and answers with the findings, or with why it couldn't read them.
 * It reads no git, so nothing in it holds `terminate` past the bound. It
 * runs at a lowered priority on Linux, where that lowers this thread alone.
 */

const { files } = workerData as { files: { file: string; baseFile: string; base: string | null; head: string }[] };

// A parse yields the CPU to the server's own thread (Verification standard 2.20), as the wiki attachment worker's does.
if (process.platform === "linux") {
  try {
    os.setPriority(10);
  } catch {
    // A container that refuses the change reads the files at the priority it has.
  }
}

try {
  const findings: Finding[] = [];
  for (const f of files) findings.push(...anchorFindings(f.base, f.head, f.file, f.baseFile));
  parentPort!.postMessage({ findings });
} catch (e) {
  parentPort!.postMessage({ failed: (e as Error).message });
}
