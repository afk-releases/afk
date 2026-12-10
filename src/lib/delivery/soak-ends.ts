import { exitWords } from "../exit-note";
import type { SoakEndReport, SoakEvent } from "../store/soak-events";

/**
 * The crashes a soak's load runs showed, each as the place's store kept it
 * (AFK-13579), in the words `soak:crashes` lists beneath its count and the
 * ops manager's *Staging freed* wake carries: so a crash on staging reads
 * from the hub whatever replaced the place's pod after it, the soak's own
 * restart included. A run reports every end of the version so far, so each
 * is said once, after the first run that showed it. An end that left a note
 * as it exited (AFK-13589) reads as a lost lease or a stop that couldn't
 * finish, with the line it logged, apart from one that left none.
 */

const MiB = 2 ** 20;
const mib = (bytes: number | null) => (bytes === null ? null : `${Math.round(bytes / MiB)} MiB`);
const second = (iso: string) => `${iso.slice(0, 19).replace("T", " ")} UTC`;

/** A size and the limit it is of, where one is kept. */
const ofLimit = (word: string, bytes: number | null, limit: number | null) => (bytes === null ? null : `${word} ${mib(bytes)}${limit === null ? "" : ` of ${mib(limit)}`}`);

/** What an end's last write and last row held, or that nothing was kept. */
function memoryWords(e: SoakEndReport): string {
  const said = [ofLimit("working set", e.cgBytes, e.cgMax), ofLimit("RSS", e.rssBytes, null), ofLimit("heap", e.heapBytes, e.heapLimit), ofLimit("live heap", e.liveHeapBytes, null)].filter(Boolean);
  return said.length ? said.join(", ") : "no memory kept";
}

/** An end's last lease failure, or that its last row holds none. */
function leaseWords(e: SoakEndReport): string {
  if (!e.leaseFailedAt && !e.leaseError) return "no lease failure in its last row";
  const at = e.leaseFailedAt ? ` at ${second(e.leaseFailedAt)}` : "";
  return `last lease failure${at}: ${e.leaseError ?? "no message"}`;
}

/** Why an end exited, from its note, or that it left none, as a crash or a kill leaves none. */
function exitNoteWords(e: SoakEndReport): string {
  if (!e.exitCause) return "no note of why it exited";
  return exitWords({ cause: e.exitCause, reason: e.exitReason ?? "no line" });
}

/** An end's container exit, as the process after it read it from the pod (AFK-6322), or that none was read. */
function containerWords(e: SoakEndReport): string {
  const fields = [["exit code", e.termCode], ["reason", e.termReason], ["signal", e.termSignal]] as const;
  const said = fields.filter(([, v]) => v !== null && v !== undefined).map(([word, v]) => `${word} ${v}`);
  if (!said.length && !e.termAt) return "its container's exit unread";
  return `its container ended${e.termAt ? ` at ${second(e.termAt)}` : ""}${said.length ? ` with ${said.join(", ")}` : ""}`;
}

/** One end, in words: the process, its last write, why it exited, its memory, its last lease failure, and its container's exit. */
export function endWords(e: SoakEndReport): string {
  const found = e.foundAt ? `, found by the process after it at ${second(e.foundAt)}` : "";
  return `the ${e.role} ${e.holder} ended with no stop mark after its last write at ${second(e.lastAt)}${found}: ${exitNoteWords(e)}; ${memoryWords(e)}; ${leaseWords(e)}; ${containerWords(e)}`;
}

/** Each run's ends that no run before it showed, in words, keyed by the run's id. */
export function newEnds(runs: SoakEvent[]): Map<string, string[]> {
  const seen = new Set<string>();
  const out = new Map<string, string[]>();
  for (const run of runs) {
    const fresh = (run.ends ?? []).filter((e) => !seen.has(e.holder));
    for (const e of fresh) seen.add(e.holder);
    if (fresh.length) out.set(run.id, fresh.map(endWords));
  }
  return out;
}
