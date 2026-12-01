import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { clientOfProduct, scopeOfSession } from "../scope-of";
import { PULL_SILENT_MS } from "../runner-link";
import { log } from "../log";

/**
 * A cell agent's gap, and the runners it holds up (AFK-7770). A pod's runner
 * reaches the hub only through its cell agent's forwarder, so while that
 * agent is replaced (its self-upgrade, a fence delivery's restart, a crash)
 * every runner in the cell goes quiet at once. On 17 Nov 2026 Recreate kept
 * Dev Squad's agent away about two minutes, and the hub called all fifteen
 * live runners dead at their 90 s of silence. Here the hub keeps when each
 * cell's agent was last heard, and a runner's silence while its agent is
 * away, or just back, is not its death.
 */

/** How long a cell's agent may go unheard, holding no poll, before it is away: past the agent's own round between polls. */
export const AGENT_AWAY_MS = 30_000;
/** The longest a runner is held for its agent's gap: past it, a silence is a death even while the agent is away. */
export const AGENT_GAP_MAX_MS = 10 * 60_000;
/** How long a session's cell is kept before it is read again: a client moves rarely, and every pulling link asks at each look of its watcher. */
const CELL_KEPT_MS = 10 * 60_000;

interface AgentHeard {
  /** When it was last heard: a hello, a poll's start or end, a task's answer. */
  at: number;
  /** Its polls the hub holds now: an agent waiting on one is heard throughout. */
  holding: number;
  /** When it was heard again after its last gap, and when that gap opened. */
  back: number | null;
  /** The sessions whose runners' silence its present gap has excused. */
  excused: Set<string>;
  /** Whether this server has heard it at all: a first hello is no return from a gap. */
  seen: boolean;
}

interface State {
  /** When this server started: a cell it has never heard is taken as heard then. */
  started: number;
  agents: Map<string, AgentHeard>;
  cells: Map<string, { cellId: string | null; at: number }>;
  /** The reads of sessions' cells under way. */
  reading: Map<string, Promise<void>>;
}

const g = globalThis as unknown as { __afkAgentGap?: State };
const state: State = (g.__afkAgentGap ??= { started: Date.now(), agents: new Map(), cells: new Map(), reading: new Map() });

function agentOf(cellId: string): AgentHeard {
  let a = state.agents.get(cellId);
  if (!a) state.agents.set(cellId, (a = { at: state.started, holding: 0, back: null, excused: new Set(), seen: false }));
  return a;
}

function away(a: AgentHeard, now: number): boolean {
  return a.holding === 0 && now - a.at > AGENT_AWAY_MS;
}

/** A cell's agent was heard: one coming back from a gap says how long it was away, and how many runners it held. */
export function agentHeard(cellId: string, now = Date.now()): void {
  const a = agentOf(cellId);
  if (away(a, now)) {
    const from = a.at;
    const held = a.excused.size;
    a.back = now;
    a.excused = new Set();
    if (a.seen || held > 0)
      void getCell(cellId)
      .then((cell) => log.info("cells", gapLine(cell?.name ?? cellId, from, now, held)))
      .catch(() => log.info("cells", gapLine(cellId, from, now, held)));
  }
  a.at = Math.max(a.at, now);
  a.seen = true;
}

/** What a cell agent's gap is said as, once it is back. */
export function gapLine(cell: string, from: number, to: number, held: number): string {
  const runners = held === 0 ? "no runner went unheard meanwhile" : `${held === 1 ? "1 runner" : `${held} runners`} unheard meanwhile held, not called dead`;
  return `the agent in ${cell} was away from ${new Date(from).toISOString()} to ${new Date(to).toISOString()} (${Math.round((to - from) / 1000)} s): ${runners}`;
}

/**
 * Whether this server has heard a cell's agent within `ms`, an agent whose
 * poll it holds being heard throughout (AFK-3922): what a cell's state reads
 * where its row was read long ago, since the row's stamp moves no
 * generation. Null where this server has never heard it.
 */
export function agentHeardWithin(cellId: string, ms: number, now = Date.now()): boolean | null {
  const a = state.agents.get(cellId);
  if (!a?.seen) return null;
  return a.holding > 0 || now - a.at <= ms;
}

/**
 * Whether this server has heard a cell's agent after `since` (AFK-12657): a
 * hello, a poll's start or end, a task's answer. A poll held from before
 * `since` is no word since, as an agent killed while the hub held it never
 * ends it.
 */
export function agentHeardSince(cellId: string, since: number): boolean {
  const a = state.agents.get(cellId);
  return !!a?.seen && a.at > since;
}

/** A poll the hub holds for a cell's agent: heard at its start and its end, and throughout. The result ends it. */
export function agentPolling(cellId: string, now = Date.now()): () => void {
  agentHeard(cellId, now);
  agentOf(cellId).holding++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    agentHeard(cellId);
    const a = agentOf(cellId);
    a.holding = Math.max(0, a.holding - 1);
  };
}

/**
 * Whether a pulling runner unheard since `heardAt` is held for its cell
 * agent's gap rather than called dead: while the agent is away, up to
 * {@link AGENT_GAP_MAX_MS} of the runner's silence; once it is back, a full
 * {@link PULL_SILENT_MS} from its return, the runner's time to reach the new
 * forwarder. A session whose cell is not yet read is not held.
 */
export function runnerSilenceExcused(sessionId: string, heardAt: number, now = Date.now()): boolean {
  // Read at every look, so a gap finds it read: a read begun only at the 90 s came too late (a pinned copy, 17 Nov 2026).
  const cellId = cellOfSession(sessionId, now);
  if (!cellId || now - heardAt <= PULL_SILENT_MS) return false;
  const a = agentOf(cellId);
  if (away(a, now)) {
    if (now - heardAt > AGENT_GAP_MAX_MS) return false;
    a.excused.add(sessionId);
    return true;
  }
  return a.back !== null && a.back > heardAt && now - a.back <= PULL_SILENT_MS;
}

/** The cell that serves a session's client, as last read; a read is started where none is kept or it is old. */
function cellOfSession(sessionId: string, now: number): string | null {
  // A session read long ago and not asked about since is gone: forget it, so the map holds only live links' sessions.
  if (state.cells.size > 500) for (const [id, c] of state.cells) if (now - c.at > 2 * CELL_KEPT_MS) state.cells.delete(id);
  const kept = state.cells.get(sessionId);
  if ((!kept || now - kept.at > CELL_KEPT_MS) && !state.reading.has(sessionId)) {
    state.reading.set(
      sessionId,
      readCell(sessionId)
        .then((cellId) => void state.cells.set(sessionId, { cellId, at: Date.now() }))
        .catch((e) => log.warn("cells", `session ${sessionId}'s cell was not read: ${(e as Error).message}`))
        .finally(() => state.reading.delete(sessionId)),
    );
  }
  return kept?.cellId ?? null;
}

async function readCell(sessionId: string): Promise<string | null> {
  const scope = await scopeOfSession(sessionId);
  const clientId = scope?.kind === "client" ? scope.id : scope?.kind === "product" ? await clientOfProduct(scope.id) : null;
  return clientId ? ((await getClient(clientId))?.cellId ?? null) : null;
}

/** Every read of a session's cell under way, ended: a test's look a second apart, which a read takes milliseconds of on a server but can outlast under a loaded suite's fake clock (AFK-7995). */
export async function cellReads(): Promise<void> {
  await Promise.all(state.reading.values());
}

/** Forget every agent heard and every session's cell: a test's fresh server. */
export function resetAgentGaps(now = Date.now()): void {
  state.started = now;
  state.agents.clear();
  state.cells.clear();
  state.reading.clear();
}
