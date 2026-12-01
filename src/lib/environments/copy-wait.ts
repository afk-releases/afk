import { BY_PLATFORM, COPY_WAIT_NAMES, type CopyWaitName, type Todo, type TodoWait } from "../domain/todos";
import { stampCopyWait } from "../store/bound/products";
import { getSetting } from "../store/bound/settings";
import { queuePlace, type FullCopy } from "./full-copy-lines";

/**
 * A Do parked on its own sandbox copy (AFK-10914): `wait_for({ copy })`
 * while its full or kind copy is queued or being made, which takes 40
 * minutes or more once room comes. While it waits, the full copies' sweep
 * keeps every copy the Do holds (`holderRests` with `FULL_COPY_KEEPS`), so the copy
 * keeps its place in the queue and the cluster being made for it. Each
 * minute the park sweep reads the copy: it writes the copy's state and
 * place onto the wait only where either changed, since each write is a row
 * of the todo's history, and meets the wait once the copy is ready, has
 * failed or is gone, saying which. The hour ceiling parks a Do holding such
 * a copy on this wait, on the copy it asked for first, rather than with
 * nothing to wake it.
 */

type CopyWait = Extract<TodoWait, { kind: "copy" }>;

/** The states a copy wait is written in and waits through. */
const WAITING: ReadonlySet<FullCopy["state"]> = new Set(["queued", "making", "installing"]);

function isWaitName(name: string): name is CopyWaitName {
  return (COPY_WAIT_NAMES as readonly string[]).includes(name);
}

/**
 * Every full copy afk keeps, read so that a failed read throws rather than
 * reads as none: the park sweep logs a reader that throws and reads its wait
 * as not met, where an empty read would meet every copy wait as gone.
 */
async function readCopies(): Promise<FullCopy[]> {
  return Object.values(JSON.parse((await getSetting("full_copies")) ?? "{}") as Record<string, FullCopy>);
}

/** The wait on `copy` as it stands, for a copy queued or being made. */
function waitOn(copy: FullCopy & { name: CopyWaitName }, all: FullCopy[]): CopyWait {
  const state = copy.state as NonNullable<CopyWait["state"]>;
  return { kind: "copy", group: copy.group, name: copy.name, state, ...(state === "queued" ? { place: queuePlace(copy, all) } : {}) };
}

/** A Do session's own sandbox copies, by what it holds. */
function heldBy(sessionId: string, all: FullCopy[]): (FullCopy & { name: CopyWaitName })[] {
  return all.filter((c): c is FullCopy & { name: CopyWaitName } => c.holder === `session:${sessionId}` && isWaitName(c.name));
}

/**
 * The copy wait a Do writes on `name`. Throws, for `wait_for` to say, where
 * it holds no such copy, or holds one that is no longer queued or being made.
 */
export async function copyWaitFor(sessionId: string, name: CopyWaitName, all?: FullCopy[]): Promise<CopyWait> {
  const copies = all ?? await readCopies();
  const copy = heldBy(sessionId, copies).find((c) => c.name === name);
  if (!copy) throw new Error(`you hold no ${name} copy in the sandbox: wait_for copy only once pinned_copy has queued it for you`);
  if (!WAITING.has(copy.state)) throw new Error(`your ${name} copy is ${copy.state}, not queued or being made: call pinned_copy again to read it`);
  return waitOn(copy, copies);
}

/** What the card shows a Do the hour ceiling parked on its copy doing (AFK-10914). */
export const COPY_CEILING_WHY = "parked by afk after an hour of waiting";

/** The wait the hour ceiling parks a Do on (AFK-10914): its copy queued or being made that it asked for first, or null where it holds none. */
export async function ceilingCopyWait(sessionId: string, all?: FullCopy[]): Promise<CopyWait | null> {
  const copies = all ?? await readCopies();
  const first = heldBy(sessionId, copies)
    .filter((c) => WAITING.has(c.state))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0];
  return first ? waitOn(first, copies) : null;
}

/** How long the hour ceiling rests a Do holding a ready copy (AFK-11117): it reads its run once that is up, and rests again for as long as it likes. */
export const CEILING_REST_MS = 30 * 60_000;

/** What the card shows, and the revival quotes, of a Do the hour ceiling rested beside its ready copy (AFK-11117). */
export const READY_CEILING_WHY = "rested by afk after an hour of waiting, its ready sandbox copy and the run in it kept; a longer rest is rest_until's to set";

/**
 * The rest the hour ceiling gives a Do holding a ready copy of its own and
 * none still queued or being made (AFK-11117): `CEILING_REST_MS` on the
 * clock, for its work proving itself, which keeps the copy where a plain
 * park would end it. Null where it holds no ready copy.
 */
export async function ceilingReadyRest(sessionId: string, now: number, all?: FullCopy[]): Promise<{ at: string; why: string; for: "proving" } | null> {
  const copies = all ?? await readCopies();
  if (!heldBy(sessionId, copies).some((c) => c.state === "ready")) return null;
  return { at: new Date(now + CEILING_REST_MS).toISOString(), why: READY_CEILING_WHY, for: "proving" };
}

/** How a copy wait ended, read from its copy: gone where the copy is ending, missing or no copy a Do waits on; null while it still waits. */
function outcomeOf(copy: FullCopy | undefined): NonNullable<CopyWait["outcome"]> | null {
  if (!copy || copy.state === "ending") return "gone";
  if (!isWaitName(copy.name)) return "gone";
  return copy.state === "ready" || copy.state === "failed" ? copy.state : null;
}

/** What the copies say of a copy wait now: how it ended, or what of its state and place changed, or nothing. */
export function copyWaitReading(wait: CopyWait, all: FullCopy[]): { outcome: NonNullable<CopyWait["outcome"]> } | { patch: Partial<CopyWait> } | null {
  const copy = all.find((c) => c.group === wait.group);
  const outcome = outcomeOf(copy);
  if (outcome) return { outcome };
  const now = waitOn(copy as FullCopy & { name: CopyWaitName }, all);
  if (now.state === wait.state && (now.place ?? null) === (wait.place ?? null)) return null;
  return { patch: { state: now.state, place: now.place } };
}

/** The park sweep's read of a copy wait: true once it is met, with the outcome written onto it; a change of state or place written without meeting it. */
export async function copyWaitMet(wait: CopyWait, todo: Pick<Todo, "id">, read: () => Promise<FullCopy[]> = readCopies): Promise<boolean> {
  const reading = copyWaitReading(wait, await read());
  if (!reading) return false;
  if ("outcome" in reading) {
    await stampCopyWait(BY_PLATFORM, todo.id, wait.group, { outcome: reading.outcome });
    return true;
  }
  // JSON drops a place gone undefined, so a copy claimed from the queue writes `place: null` in its stead.
  await stampCopyWait(BY_PLATFORM, todo.id, wait.group, { state: reading.patch.state, place: reading.patch.place ?? null });
  return false;
}
