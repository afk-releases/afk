import path from "node:path";
import { Worker } from "node:worker_threads";
import { run } from "../run-command";
import { changedOf, report, type Finding } from "./report";

/**
 * The doc anchors check before a change Verify's round (AFK-12957): where
 * the repo's main holds `scripts/doc-anchors.mts` (AFK-9568), the reading
 * it runs, from where the branch leaves main to its head, refuses the ask
 * where it lists a doc comment the branch left above a declaration it
 * doesn't describe, naming each in the script's own words. The server
 * reads each changed file's text with git, and the worker (`worker.mts`)
 * parses it, off the server's thread. It fails open, as the other
 * model-free checks do: a reading that fails or outlasts its bound opens
 * the round with a notice.
 */

/** Where the repo keeps the script whose presence on main turns the check on. */
export const DOC_ANCHORS_SCRIPT = "scripts/doc-anchors.mts";

/**
 * How long the reading runs, git included, before the round opens without
 * it: it protects the Do's `wait_for` call, which holds for every gate. On
 * 4 Dec 2026 this reading took 6.8 s over afk's last 300 landings (885
 * files), git included, and a Do's branch changes tens of files, so a minute
 * is room for any branch a Verify would read, well inside the two minutes
 * the scans before it are given (`SCAN_BEFORE_ROUND_MS`).
 */
export const DOC_ANCHORS_BOUND_MS = 60_000;

/**
 * The worker's old-generation heap, which bounds the files' texts it is
 * handed and the syntax tree of the one it parses, and so what an ask adds
 * to the hub's memory. On 4 Dec 2026 afk's last 300 landings (885 files,
 * 43 MB of text at both sides) parsed within it, the used heap peaking at
 * 235 MB, and its last 20 (117 files) at 106 MB: room for any branch a
 * Verify would read, and a larger one ends the worker, which opens the
 * round with a notice.
 */
export const DOC_ANCHORS_HEAP_MB = 256;

/**
 * How many `git show` reads run at once, each a git child of the hub's
 * server: it bounds what one ask adds to the server's processes and to the
 * bare repo's disk reads beside every other gate's git, while reading a
 * branch's files in a few seconds. Eight at once, the same as the lander's
 * registry lookups (`LOOKUPS_AT_ONCE`), read afk's last 300 landings (870
 * files, both sides) in 6.4 s on 4 Dec 2026, the server's event loop held
 * 37 ms at most.
 */
const READS_AT_ONCE = 8;

/**
 * How long one git child may run before it is killed. The bound's abort stops
 * the reading starting more of them but reaches none already running, so a
 * child hung on a locked or broken repo would outlive the ask without this. A
 * read here takes milliseconds; half the bound leaves any real one room.
 */
const GIT_READ_MS = DOC_ANCHORS_BOUND_MS / 2;

/** The worker's module, in the tree the server runs from. */
export function docAnchorsWorker(cwd = process.cwd()): string {
  return path.join(/*turbopackIgnore: true*/ cwd, "src", "lib", "doc-anchors", "worker.mts");
}

/** A change as the check reads it: the bare repo `git`, its main `main`, and the change from `base` (the merge base with main) to `head`. */
export interface AnchorsChange {
  git: string;
  main: string;
  base: string;
  head: string;
}

/**
 * The check over `at`: a refusal, a notice, or nothing where main lacks the
 * script or the branch leaves every doc comment where it was. `bound` and
 * `worker` are a test's stand-ins.
 */
export async function docAnchorsBefore(at: AnchorsChange, { bound = DOC_ANCHORS_BOUND_MS, worker = docAnchorsWorker() } = {}): Promise<{ refused: string } | { notice?: string }> {
  const { git, main, base, head } = at;
  const has = await run("git", ["cat-file", "-e", `${main}:${DOC_ANCHORS_SCRIPT}`], git, undefined, GIT_READ_MS);
  if (!has.ok) return {};
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const past = new Promise<"bound">((resolve) => {
    timer = setTimeout(() => resolve("bound"), bound);
  });
  const read = readChange(at, worker, stop.signal).catch((e: unknown) => ({ failed: e instanceof Error ? e.message : String(e) }));
  const out = await Promise.race([read, past]).finally(() => clearTimeout(timer));
  if (out === "bound") {
    stop.abort();
    return { notice: `The doc anchors check (\`${DOC_ANCHORS_SCRIPT}\`) gave no answer within ${bound / 1000} s, so this round opened unread. Run it on your head and quote what it prints.` };
  }
  if ("failed" in out) return { notice: `The doc anchors check (\`${DOC_ANCHORS_SCRIPT}\`) couldn't run: ${out.failed.slice(0, 500)}. This round opened unread: run it on your head and quote what it prints.` };
  if (out.findings.length === 0) return {};
  return { refused: docAnchorsRefusal({ mergeBase: base, head, files: out.files, findings: out.findings, ok: false }) };
}

/** The words a refused ask hears: what the check found, each fault as the script prints it. */
export function docAnchorsRefusal(r: Parameters<typeof report>[0]): string {
  return `The doc anchors check (\`${DOC_ANCHORS_SCRIPT}\`, which main holds, so the hub ran its own copy of the reading) lists a doc comment your branch left above a declaration it doesn't describe, which a Verify sends back however small (rule 2.11). No Verify was asked for. Put each comment back above the declaration it describes, or remove it where nothing is left for it to describe, push again and ask for your Verify again. It said:\n${report(r)}`;
}

/** Each changed file's text at both sides, read with git, then parsed in the worker. */
async function readChange({ git, base, head }: AnchorsChange, worker: string, signal: AbortSignal): Promise<{ files: string[]; findings: Finding[] }> {
  const names = await run("git", ["diff", "--name-status", "-M", "--no-ext-diff", base, head], git, undefined, GIT_READ_MS);
  if (!names.ok) throw new Error(`the paths from ${base.slice(0, 7)} to ${head.slice(0, 7)} couldn't be read: ${names.stderr.slice(0, 300)}`);
  const changed = changedOf(names.stdout);
  const files: { file: string; baseFile: string; base: string | null; head: string }[] = [];
  for (let i = 0; i < changed.length && !signal.aborted; i += READS_AT_ONCE) {
    const texts = await Promise.all(
      changed.slice(i, i + READS_AT_ONCE).map(async (c) => {
        const after = await show(git, head, c.head);
        if (after === null) return null;
        return { file: c.head, baseFile: c.base ?? c.head, base: c.base === null ? null : await show(git, base, c.base), head: after };
      }),
    );
    for (const t of texts) if (t) files.push(t);
  }
  if (signal.aborted) return { files: [], findings: [] };
  return { files: changed.map((c) => c.head), findings: await parsed(files, worker, signal) };
}

/** `file` as `rev` holds it, or null where `rev` lacks it. */
async function show(git: string, rev: string, file: string): Promise<string | null> {
  const r = await run("git", ["show", `${rev}:${file}`], git, undefined, GIT_READ_MS);
  return r.ok ? r.stdout : null;
}

/** The findings the worker reads from the files' texts, ended exactly once: at its answer, its error or exit, or at `signal`. */
function parsed(files: { file: string; baseFile: string; base: string | null; head: string }[], module: string, signal: AbortSignal): Promise<Finding[]> {
  return new Promise((resolve, reject) => {
    let done = false;
    const w = new Worker(module, {
      workerData: { files },
      resourceLimits: { maxOldGenerationSizeMb: DOC_ANCHORS_HEAP_MB },
      // The worker's .ts imports, under a package.json with no "type", print a warning on each start; it says nothing a reader needs.
      execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"],
    });
    const end = (f: () => void) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", stop);
      w.terminate().catch(() => {});
      f();
    };
    const stop = () => end(() => reject(new Error("past its bound")));
    signal.addEventListener("abort", stop);
    w.on("message", (m: { findings?: Finding[]; failed?: string }) => end(() => (m.findings ? resolve(m.findings) : reject(new Error(m.failed ?? "the worker answered nothing")))));
    w.on("error", (e: Error) => end(() => reject(e)));
    w.on("exit", (code) => end(() => reject(new Error(`the worker exited ${code} before it answered`))));
  });
}
