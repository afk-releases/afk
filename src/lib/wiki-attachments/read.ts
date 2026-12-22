import path from "node:path";
import { Worker } from "node:worker_threads";
import { ConnectionRefused } from "../connections/types";
import type { AttachmentKind } from "./text";

/**
 * Reading a wiki attachment's bytes as text (AFK-10338), off the server's
 * thread: each file is parsed in a worker of its own, under
 * `resourceLimits`, and terminated at its time cap, since only a worker can
 * be stopped mid-parse without freezing the hub (the Security lead's call
 * for PDFs, AFK-10317, held for every type). At most two downloads and
 * parses run at once on a server, and the rest wait their turn, so 50 MB
 * files and a worker per call can't grow the hub's memory without bound
 * across a client's sessions.
 *
 * The worker is `worker.mts`, run by Node's type stripping from the
 * release's own tree, as the runner is (`next.config.ts` traces it).
 */

/**
 * How long a parse runs before afk terminates its worker: the parse's share
 * of the 120 s a Kiro session's `afk-tool` call is cut at, beside the 30 s
 * download (`ATLASSIAN_DOWNLOAD_MS`), the 60 s slot wait and the two 3 s
 * reads (AFK-10338's body, AFK-10315's answer).
 */
export const PARSE_CAP_MS = 20_000;
/**
 * The worker's old-generation heap, which bounds the text a file makes and
 * the nodes made on the way (AFK-10315's answer on AFK-10338). With the two
 * slots it adds at most 512 MB to the hub's memory, beside the inflated
 * bytes `WHOLE_CAP` bounds; the young generation and the stack keep
 * Node's defaults for a worker.
 */
export const WORKER_HEAP_MB = 256;
/** How many downloads and parses run at once on a server. */
export const ATTACHMENT_SLOTS = 2;
/** How long a call waits for a slot before it is refused. */
export const SLOT_WAIT_MS = 60_000;

/** The worker's module, in the tree the server runs from. */
export function workerPath(cwd = process.cwd()): string {
  return path.join(/*turbopackIgnore: true*/ cwd, "src", "lib", "wiki-attachments", "worker.mts");
}

/** The words a parse past its cap ends in. */
export function parseCapWords(file: string, ms = PARSE_CAP_MS): string {
  return `afk stopped reading ${file} after ${ms / 1000} s.`;
}

export const SLOTS_BUSY = "afk is reading two other attachments; try again in a minute.";

/**
 * The text of `bytes` read as `kind`, from character `from`, at most `most`
 * characters, with the whole text's length. Refused in words where the
 * worker refuses the file, runs out of memory or passes its cap; the words
 * name `saidMs`, where a caller's cap is what is left of a longer bound.
 */
export function readAttachmentText(
  o: { bytes: Uint8Array; kind: AttachmentKind; file: string; from: number; most: number },
  capMs = PARSE_CAP_MS,
  heapMb = WORKER_HEAP_MB,
  saidMs = capMs,
): Promise<{ text: string; length: number }> {
  // The worker takes the bytes' buffer whole, so a view onto a larger buffer is copied into one of its own first.
  const own = o.bytes.byteOffset === 0 && o.bytes.byteLength === o.bytes.buffer.byteLength && o.bytes.buffer instanceof ArrayBuffer ? o.bytes : new Uint8Array(o.bytes);
  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(workerPath(), {
      workerData: { bytes: own, kind: o.kind, file: o.file, from: o.from, most: o.most },
      transferList: [own.buffer as ArrayBuffer],
      resourceLimits: { maxOldGenerationSizeMb: heapMb },
      // The worker's .ts imports, under a package.json with no "type", print a warning on each start; it says nothing a reader needs.
      execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"],
      // pdf.js warns on stderr at each start that it has no canvas to render with, which afk never does: the worker's answers and failures come as messages and errors, so its stderr is read and dropped.
      stderr: true,
    });
    worker.stderr.resume();
    const end = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      f();
    };
    const timer = setTimeout(() => end(() => reject(new ConnectionRefused(parseCapWords(o.file, saidMs)))), capMs);
    worker.on("message", (m: { text?: string; length?: number; refused?: string }) =>
      end(() => (m.refused !== undefined ? reject(new ConnectionRefused(m.refused)) : resolve({ text: m.text ?? "", length: m.length ?? 0 }))),
    );
    worker.on("error", (e: Error & { code?: string }) =>
      end(() =>
        reject(
          new ConnectionRefused(
            e.code === "ERR_WORKER_OUT_OF_MEMORY" ? `afk stopped reading ${o.file}: it needed more memory than afk gives one file.` : `afk couldn't read ${o.file}: ${e.message}`,
          ),
        ),
      ),
    );
    worker.on("exit", (code) => end(() => reject(new ConnectionRefused(`afk couldn't read ${o.file}: its reader stopped (exit ${code}).`))));
  });
}

// One count of slots for the whole server: each bundle loads this module, and all of them share these two slots.
const g = globalThis as unknown as { __afkWikiAttachmentSlots?: { busy: number; waiting: (() => void)[] } };
const slots = (g.__afkWikiAttachmentSlots ??= { busy: 0, waiting: [] });

/**
 * Run `fn` in one of the server's `ATTACHMENT_SLOTS`, waiting up to
 * `waitMs` for one to free, in the order the calls came, and refused in
 * `SLOTS_BUSY` past it.
 */
export async function inSlot<T>(fn: () => Promise<T>, waitMs = SLOT_WAIT_MS): Promise<T> {
  if (slots.busy < ATTACHMENT_SLOTS) slots.busy++;
  else {
    await new Promise<void>((resolve, reject) => {
      const take = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const at = slots.waiting.indexOf(take);
        if (at >= 0) slots.waiting.splice(at, 1);
        reject(new ConnectionRefused(SLOTS_BUSY));
      }, waitMs);
      slots.waiting.push(take);
    });
  }
  try {
    return await fn();
  } finally {
    // A slot freed passes straight to the next in line, so it never counts as free while a call waits.
    const next = slots.waiting.shift();
    if (next) next();
    else slots.busy--;
  }
}

/** For tests: how many slots are taken, and how many calls wait. */
export function slotsNow(): { busy: number; waiting: number } {
  return { busy: slots.busy, waiting: slots.waiting.length };
}
