import os from "node:os";
import { parentPort, workerData } from "node:worker_threads";
import { pdfText } from "./pdf.ts";
import { AttachmentRefused, attachmentText, type AttachmentKind } from "./text.ts";

/**
 * The worker a wiki attachment is read in (AFK-10338), started by `read.ts`
 * under `resourceLimits` and terminated at its time cap. It is run by Node's
 * type stripping from the release's own tree, as the runner is, so
 * `next.config.ts` traces it and what it imports into the hub's build.
 *
 * It takes the file's bytes and kind, and answers with the text from `from`,
 * at most `most` characters of it, and the whole text's length, or with a
 * refusal in words the session reads. It runs at a lowered priority on
 * Linux, where that lowers this thread alone.
 */

const { bytes, kind, file, from, most } = workerData as { bytes: Uint8Array; kind: AttachmentKind; file: string; from: number; most: number };

// A parse yields the CPU to the server's own thread (Verification standard 2.20). On Linux a priority is a thread's, so this lowers the worker alone; on macOS it would lower the whole server, so it is left there.
if (process.platform === "linux") {
  try {
    os.setPriority(10);
  } catch {
    // A container that refuses the change reads the file at the priority it has.
  }
}

try {
  const text = kind === "pdf" ? await pdfText(bytes, file) : attachmentText(kind, bytes, file);
  parentPort!.postMessage({ text: text.slice(from, from + most), length: text.length });
} catch (e) {
  parentPort!.postMessage({ refused: e instanceof AttachmentRefused ? e.message : `afk couldn't read ${file}: ${(e as Error).message}` });
}
