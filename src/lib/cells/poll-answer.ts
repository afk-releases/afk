import { log } from "../log";
import { outsideRequest } from "../request-note";
import type { CellOrders, GatewayOrders } from "./types";

/**
 * A poll's answer within its agent's timeout (AFK-5322).
 *
 * The agent gives up on a poll's answer after {@link AGENT_POLL_TIMEOUT_MS},
 * and the work after the hold grows with what the cell runs: at 113 sessions
 * live it took 39 to 56 s alone. So each answer goes by a deadline counted
 * from the poll's arrival, {@link POLL_ANSWER_MS}, and a hello's by
 * {@link HELLO_ANSWER_MS}. The hold leaves room before it for what each part
 * of the cell's answers last took to settle ({@link holdFor}). What every
 * answer carries, the base orders, is always waited for: the pre-hold work
 * and those reads stay outside the deadline, bounded by the hold's shortening
 * and read by the slow poll line.
 *
 * The two parts an answer may go without, its gateway orders and its session
 * verdicts, run beside the base, and one that hasn't settled by the deadline
 * is left out; the agent applies each only where it is there. Gateway orders
 * still building stay in the cell's slot, and the next answer, a poll's or a
 * hello's, carries them, stamped with when their build began (AFK-2972),
 * unless an act of the kill switch came after that start. Verdicts make their
 * acts only once an answer carries them (`judgeSandboxes`), so verdicts left
 * out leave no mark; no poll judges again while a judging still runs. A run
 * in flight past {@link PART_BOUND_MS} is let go, so one that never settles
 * can't stop a part for good.
 */

/** How long an agent waits on a poll's answer before it gives up and says hello again (`POLL_TIMEOUT_MS`, `cell-agent/agent.mts`). */
export const AGENT_POLL_TIMEOUT_MS = 40_000;

/** How long an agent waits on a hello's answer (`call`'s default in `cell-agent/agent.mts`). */
export const AGENT_HELLO_TIMEOUT_MS = 30_000;

/** The time an answer leaves its agent for the way back: the route's read of the request before `began`, the answer's writing, and the network. */
export const ANSWER_MARGIN_MS = 10_000;

/** How long after a poll reaches the hub its answer goes at the latest. */
export const POLL_ANSWER_MS = AGENT_POLL_TIMEOUT_MS - ANSWER_MARGIN_MS;

/** How long after a hello reaches the hub its answer goes at the latest. */
export const HELLO_ANSWER_MS = AGENT_HELLO_TIMEOUT_MS - ANSWER_MARGIN_MS;

/** The longest a part's run is waited on across answers: under the three minutes a gateway may go behind its orders before it is shown behind (`BEHIND_MS`). */
export const PART_BOUND_MS = 120_000;

/** Verdicts judged, and their acts, made once an answer carries them. */
export interface Judged {
  orders: Pick<CellOrders, "sandboxes" | "warm">;
  carry: () => Promise<void>;
}

/** What a poll's answer is made of: what every answer carries, and the two parts it may go without. */
export interface AnswerParts {
  base: () => Promise<CellOrders>;
  /** Where the cell runs a gateway. */
  gateway?: () => Promise<GatewayOrders>;
  /** Where its agent reported its sessions. */
  sessions?: () => Promise<Judged>;
  /** When the kill switch last acted, read with the gateway's orders: no build begun before it is carried. */
  actedAt?: () => Promise<number | null>;
}

/** An answer, the time its gateway orders' build began where it carries them, and the parts it went without. */
export interface PollAnswer {
  orders: CellOrders;
  gatewayAt: number | null;
  left: string[];
}

interface Run<T> {
  at: number;
  result: Promise<T | null>;
  /** Set once it settles. */
  settled?: number;
}

interface Kept {
  /** Gateway orders built for the cell and not yet carried, or still building. */
  gateway?: Run<GatewayOrders>;
  /** Verdicts still judging past their poll's deadline. */
  judging?: Run<Judged>;
  /** How long each part's last run took to settle, by part. */
  took: Partial<Record<Part, number>>;
}

type Part = "base" | "gateway" | "sessions";

const PART_WORDS: Record<Exclude<Part, "base">, string> = { gateway: "its gateway orders", sessions: "its session verdicts" };

const g = globalThis as unknown as { __afkPollAnswers?: Map<string, Kept> };
const kept = (g.__afkPollAnswers ??= new Map<string, Kept>());

function keptFor(cellId: string): Kept {
  let k = kept.get(cellId);
  if (!k) kept.set(cellId, (k = { took: {} }));
  return k;
}

/** How long to hold a poll that reached the hub at `began`, at most `holdMs`: what leaves room before its deadline for the slowest part of the cell's answers, as each last took to settle. */
export function holdFor(cellId: string, holdMs: number, began: number, now = Date.now()): number {
  const took = Math.max(0, ...Object.values(kept.get(cellId)?.took ?? {}));
  return Math.max(0, Math.min(holdMs, began + POLL_ANSWER_MS - now - took));
}

/** Forget every cell's kept gateway orders as the kill switch wakes the cells, whatever the store's clock read of its act. */
export function dropKeptOrders(): void {
  for (const k of kept.values()) delete k.gateway;
}

/** Forget a cell (`forget`). */
export function forgetPollAnswers(cellId: string): void {
  kept.delete(cellId);
}

const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Run `fn` as a part's run, outside the request that began it, since it may outlive that request's answer; it settles to null where it fails. */
function begin<T>(cellId: string, part: Exclude<Part, "base">, k: Kept, fn: () => Promise<T>): Run<T> {
  const run: Run<T> = { at: Date.now(), result: Promise.resolve(null) };
  run.result = outsideRequest(fn)
    .catch((e) => {
      log.warn("cells", `${cellId}: no ${part === "gateway" ? "gateway orders" : "session verdicts"} this poll: ${(e as Error).message}`);
      return null;
    })
    .finally(() => {
      run.settled = Date.now();
      k.took[part] = run.settled - run.at;
    });
  return run;
}

/** Whether a kept run is past its use: past the bound and still running, or begun before the kill switch's last act. */
function stale(run: Run<unknown>, actedAt: number | null | undefined, now: number): boolean {
  if (actedAt != null && run.at <= actedAt) return true;
  return run.settled === undefined && now - run.at > PART_BOUND_MS;
}

/** The cell's gateway run: the one kept, unless it is stale, else one begun now. */
async function gatewayRun(cellId: string, k: Kept, parts: AnswerParts): Promise<Run<GatewayOrders>> {
  const actedAt = parts.actedAt ? await parts.actedAt() : null;
  if (k.gateway && !stale(k.gateway, actedAt, Date.now())) return k.gateway;
  return (k.gateway = begin(cellId, "gateway", k, parts.gateway!));
}

/** The verdicts judged now, or null where the cell's last judging still runs within its bound. */
function judgingRun(cellId: string, k: Kept, judge: () => Promise<Judged>): Run<Judged> | null {
  if (k.judging && !stale(k.judging, null, Date.now())) return null;
  const run = begin(cellId, "sessions", k, judge);
  k.judging = run;
  void run.result.finally(() => {
    if (k.judging === run) delete k.judging;
  });
  return run;
}

const LATE = Symbol("late");

/** What `run` settled to, or LATE where it hasn't by `deadline`. */
async function by<T>(run: Run<T> | null, deadline: number): Promise<T | typeof LATE | null> {
  if (!run) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => (timer = setTimeout(() => resolve(LATE), Math.max(0, deadline - Date.now()))));
  try {
    return await Promise.race([run.result, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The base orders, timed as the base part. */
async function based(k: Kept, base: () => Promise<CellOrders>): Promise<CellOrders> {
  const at = Date.now();
  try {
    return await base();
  } finally {
    k.took.base = Date.now() - at;
  }
}

/** Say that an answer went without a part, and how long the run it waited on has taken. */
function leftLine(cellId: string, part: Exclude<Part, "base">, run: Run<unknown> | undefined, skipped: boolean): string {
  const age = run ? s(Date.now() - run.at) : "0.0 s";
  log.warn("cells", `${cellId}: its answer went without ${PART_WORDS[part]}, ${skipped ? "skipped behind a run in flight for" : "still running after"} ${age}`);
  return PART_WORDS[part];
}

/** The gateway orders an answer carries, clearing the slot once they go; null where it carries none. */
function gatewayTaken(k: Kept, run: Run<GatewayOrders> | null, got: GatewayOrders | typeof LATE | null): { carried: { gateway: GatewayOrders }; at: number } | null {
  if (!run || got === LATE) return null;
  if (k.gateway === run) delete k.gateway;
  return got ? { carried: { gateway: got }, at: run.at } : null;
}

/** The verdicts an answer carries, their acts made; null where it carries none. */
async function verdictsTaken(cellId: string, got: Judged | typeof LATE | null): Promise<Judged["orders"] | null> {
  if (!got || got === LATE) return null;
  try {
    await got.carry();
    return got.orders;
  } catch (e) {
    log.warn("cells", `${cellId}: its session verdicts went unsent, their acts failed: ${(e as Error).message}`);
    return null;
  }
}

/**
 * The cell's answer, once its parts settle or by `deadline`, whichever is
 * first. What every answer carries is always waited for.
 */
export async function answerBy(cellId: string, parts: AnswerParts, deadline: number): Promise<PollAnswer> {
  const k = keptFor(cellId);
  const base = based(k, parts.base);
  // Waited for below, so a failure here meanwhile is no unhandled rejection.
  base.catch(() => undefined);
  const judging = parts.sessions ? judgingRun(cellId, k, parts.sessions) : null;
  const gateway = parts.gateway ? await gatewayRun(cellId, k, parts) : null;
  const [orders, built, judged] = await Promise.all([base, by(gateway, deadline), by(judging, deadline)]);
  const sent = gatewayTaken(k, gateway, built);
  const verdicts = await verdictsTaken(cellId, judged);
  const left = leftOut(cellId, k, { built, judged, skipped: parts.sessions !== undefined && judging === null });
  return { orders: { ...orders, ...sent?.carried, ...verdicts }, gatewayAt: sent?.at ?? null, left };
}

/** The parts an answer went without, each said: a run late by its deadline, or verdicts skipped behind one in flight. */
function leftOut(cellId: string, k: Kept, got: { built: unknown; judged: unknown; skipped: boolean }): string[] {
  const left: string[] = [];
  if (got.built === LATE) left.push(leftLine(cellId, "gateway", k.gateway, false));
  if (got.judged === LATE) left.push(leftLine(cellId, "sessions", k.judging, false));
  if (got.skipped) left.push(leftLine(cellId, "sessions", k.judging, true));
  return left;
}
