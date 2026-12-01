import type { Todo, TodoWait } from "./domain/todos";
import { healthNeverMet, type HealthRead } from "./health-wait";
import { log } from "./log";

/**
 * The park sweep's one read of each parked health wait a tick (AFK-10049),
 * which the met check, the never-met tell, the 4xx count and the log line
 * all share. Before it the met check and `readParks` each fetched the URL,
 * nothing said what either got, and a wait on integration's public URL
 * slept a day on Dev Squad's hub with no line to say why.
 */

export type HealthWait = Extract<TodoWait, { kind: "health" }>;

/** What a tick read for one health wait. */
export interface HealthTick {
  read: HealthRead;
}

/**
 * How long a URL may answer nothing but a 4xx before its
 * wait is told as never met (AFK-10049). It protects a Do asleep for a day
 * on a URL that names no page, as AFK-9752's `/api/health` on integration
 * did. Integration went from landing to deployed in 7 to 16 minutes on Dev
 * Squad's hub on 24 Nov 2026, and an ingress can answer a 4xx while a
 * deploy rolls, so this is about twice the longest. A wait that reaches it
 * is revived with the read, free to wait again.
 */
export const LASTING_CLIENT_ERROR_MS = 30 * 60_000;

/** Each parked health wait's last state as its line named it, by todo id. Only the park clock writes it. */
const lastState = new Map<string, string>();

/** When each parked health wait's run of 4xx answers began, by todo id. Only the park clock writes it. */
const clientErrorSince = new Map<string, number>();

/** The state a line names, and what changes it: the commit, the read, or what kept an answer back. */
function stateOf(read: HealthRead): string {
  switch (read.state) {
    case "commit":
      return `commit ${read.commit}`;
    case "unanswered":
      return `unanswered: ${read.why}`;
    default:
      return `${read.state}: ${read.read}`;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Whether `deployed` carries `awaited`, in the waiting todo's product's checkouts. */
export type Carries = (deployed: string, awaited: string) => Promise<boolean>;

/**
 * Note this tick's reads: a line for each wait whose state changed, the
 * 4xx counts moved on, and every todo no longer parked on a health wait
 * forgotten. Returns why each wait will never be met, for those that won't:
 * a URL that answers 2xx without a `commit` (AFK-2733), or nothing but a
 * 4xx for `LASTING_CLIENT_ERROR_MS`.
 */
export async function noteHealthReads(
  reads: ReadonlyMap<string, { todo: Pick<Todo, "id" | "ref">; wait: HealthWait; tick: HealthTick; carries: Carries }>,
  now: number,
): Promise<Map<string, string>> {
  for (const id of [...lastState.keys()]) if (!reads.has(id)) lastState.delete(id);
  for (const id of [...clientErrorSince.keys()]) if (!reads.has(id)) clientErrorSince.delete(id);
  const never = new Map<string, string>();
  for (const [id, { todo, wait, tick, carries }] of reads) {
    const state = stateOf(tick.read);
    if (lastState.get(id) !== state) {
      lastState.set(id, state);
      log.info("park-sweep", `${todo.ref}'s health wait on ${hostOf(wait.url)} for ${wait.commit.slice(0, 7)} reads ${state}`);
    }
    if (tick.read.state === "client_error") {
      if (!clientErrorSince.has(id)) clientErrorSince.set(id, now);
    } else {
      clientErrorSince.delete(id);
    }
    const why = healthNeverMet(wait.url, tick.read) ?? lastingClientError(wait.url, tick.read, clientErrorSince.get(id), now);
    if (why) never.set(id, why);
  }
  return never;
}

function lastingClientError(url: string, read: HealthRead, since: number | undefined, now: number): string | null {
  if (read.state !== "client_error" || since === undefined || now - since < LASTING_CLIENT_ERROR_MS) return null;
  return `${url} has answered nothing but a 4xx for ${Math.round((now - since) / 60_000)} minutes, so it reports no \`commit\` and a wait on it would never be met — it read ${read.read}`;
}

/**
 * What meets the wait on this tick's read (AFK-10049), or null where
 * nothing does: the URL reports a commit that carries the awaited one
 * (`url`). Until AFK-10549 an environment's URL was met from its record too,
 * which went with the last long-lived environment (AFK-10070).
 */
export async function healthTickMet(wait: HealthWait, tick: HealthTick, carries: Carries): Promise<"url" | null> {
  return tick.read.state === "commit" && (await carries(tick.read.commit, wait.commit)) ? "url" : null;
}
