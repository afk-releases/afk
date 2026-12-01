import type { EvidenceItem } from "../domain/declared-tools";
import type { AlertGroupStateRow } from "../store/alert-poll";
import { span } from "./span";
import { utcWords } from "../moment-words";

/**
 * Two chain gates that read what the ops manager read by hand before a
 * confirming call (AFK-9442, part 7 of AFK-9415's plan), so a delivery afk
 * makes with no session waits on them as the role's call did:
 *
 * - **`alerts`**: no alert group the step names reads bad. The alert poll
 *   already raises each one (the hub's node disk at 85%, the cells' and the
 *   hub's Zot disks at 80%, a cell's gateway behind its orders, a cell's
 *   agent restarting), and the cell-start watch's alert is read as group
 *   `cell-start:<cell id>`, for the cells serving the product's client.
 *   Any bad reading holds, before it has persisted long enough to wake
 *   anyone: a promotion waits out a blip at no cost. A
 *   key named exactly that has no reading yet holds too, since nothing then
 *   says the place is well; a prefix that matches nothing is met.
 * - **`no-eval`**: no eval ran in the cell for the last 15 minutes, read from
 *   the cell's gateway (job `eval`) and from the evals this server runs
 *   there, since one whose pod waits Pending for a node has sent nothing yet.
 *   A fence's apply restarts the cell's agent, which ends a running eval and
 *   loses what it cost (the Ops policy's *Delivery*).
 *
 * Each is overridable by a Production approver, as every gate but a skipped
 * step is: a fault whose fix rides the gated release would otherwise hold
 * its own fix out (the ops manager's term, 23 Nov 2026).
 */

/** How long after a cell's last eval request a fence may go. */
export const NO_EVAL_MS = 15 * 60_000;

/** A group as the gate reads it: the alert poll's row, or the cell-start watch's alert in the same shape. */
export type AlertGroupReading = Pick<AlertGroupStateRow, "groupKey" | "label" | "state" | "firstBadAt">;

/** Whether `key` is one of `patterns`: equal to one, or starting with one that ends `*`. */
export function namesGroup(patterns: readonly string[], key: string): boolean {
  return patterns.some((p) => (p.endsWith("*") ? key.startsWith(p.slice(0, -1)) : key === p));
}

const hhmm = (at: string) => utcWords(at);
const labelOf = (g: AlertGroupReading) => g.label ?? g.groupKey;

/** The `alerts` gate's line over the product's groups now. */
export function alertsItem(key: string, patterns: readonly string[], groups: readonly AlertGroupReading[]): EvidenceItem {
  const named = groups.filter((g) => namesGroup(patterns, g.groupKey));
  const missing = patterns.filter((p) => !p.endsWith("*") && !named.some((g) => g.groupKey === p));
  const bad = named.filter((g) => g.state === "bad").sort((a, b) => (a.firstBadAt ?? "").localeCompare(b.firstBadAt ?? ""));
  const detail = [
    ...bad.map((g) => `${labelOf(g)}: bad${g.firstBadAt ? ` since ${hhmm(g.firstBadAt)}` : ""}`),
    ...missing.map((p) => `${p}: no reading yet`),
    ...named.filter((g) => g.state !== "bad").map((g) => `${labelOf(g)}: ok`),
  ];
  const n = named.length + missing.length;
  const groupsWord = (k: number) => `alert group${k === 1 ? "" : "s"}`;
  let label: string;
  if (bad.length === 1) label = `${labelOf(bad[0])} reads bad${bad[0].firstBadAt ? ` since ${hhmm(bad[0].firstBadAt)}` : ""}`;
  else if (bad.length > 1) label = `${bad.length} of ${n} ${groupsWord(n)} read bad`;
  else if (missing.length) label = `no reading yet of ${missing.join(", ")}`;
  else label = n ? `none of ${n} ${groupsWord(n)} reads bad` : `no alert group matches ${patterns.join(", ")}`;
  const met = bad.length === 0 && missing.length === 0;
  return { key, label, met, overridable: true, ...(detail.length ? { detail } : {}) };
}

/** One eval in the cell as the gate reads it: its session, and when it last sent a request, or since when it runs here. */
export interface EvalSeen {
  sessionId: string | null;
  lastAt: string;
  /** Running on this server now: the gate holds while it runs, however long ago it last sent anything. */
  running: boolean;
}

/** The `no-eval` gate's line, and the instant it clears by the clock alone, where it would. */
export function noEvalItem(key: string, cell: string, seen: readonly EvalSeen[], who: (sessionId: string | null) => string, at: Date): { item: EvidenceItem; clearsAt: number | null } {
  const now = at.getTime();
  // A session running here is read once, as running, whatever its gateway rows say.
  const runningHere = new Set(seen.filter((e) => e.running).map((e) => e.sessionId));
  const recent = seen.filter((e) => (e.running || !runningHere.has(e.sessionId)) && (e.running || now - Date.parse(e.lastAt) < NO_EVAL_MS)).sort((a, b) => Number(b.running) - Number(a.running) || b.lastAt.localeCompare(a.lastAt));
  const detail = recent.map((e) => `${who(e.sessionId)}: ${e.running ? `running since ${hhmm(e.lastAt)}` : `last request ${hhmm(e.lastAt)}`}`);
  if (recent.length === 0) return { item: { key, label: `no eval in ${cell} for ${span(NO_EVAL_MS)}`, met: true, overridable: true }, clearsAt: null };
  if (recent.some((e) => e.running)) return { item: { key, label: `an eval runs in ${cell}`, met: false, overridable: true, detail }, clearsAt: null };
  const last = Math.max(...recent.map((e) => Date.parse(e.lastAt)));
  const clearsAt = last + NO_EVAL_MS;
  return { item: { key, label: `an eval ran in ${cell} ${span(now - last)} ago: ${span(clearsAt - now)} to go`, met: false, overridable: true, detail }, clearsAt };
}

/**
 * The cell-start watch's readings as alert groups, `cell-start:<cell id>`,
 * for the cells that serve the product's client alone (AFK-9656): a cell's
 * name often names its client, and a gate line shows on that product's
 * Releases, so another client's cell is never a row, bad or ok. Bad since its
 * alert went up for such a cell whose alert is up, and ok for every other,
 * so a key naming a cell that starts sessions reads ok rather than as a key
 * with no reading yet.
 */
export function cellStartReadings(clientId: string, cells: readonly { id: string; name: string; clientIds: readonly string[] }[], up: readonly { id: string; title: string; at: string }[]): AlertGroupReading[] {
  const served = cells.filter((c) => c.clientIds.includes(clientId));
  const ids = new Set(served.map((c) => c.id));
  const ups = up.filter((a) => ids.has(a.id));
  const bad = new Set(ups.map((a) => a.id));
  return [
    ...ups.map((a) => ({ groupKey: `cell-start:${a.id}`, label: a.title, state: "bad" as const, firstBadAt: a.at })),
    ...served.filter((c) => !bad.has(c.id)).map((c) => ({ groupKey: `cell-start:${c.id}`, label: `${c.name} is starting sessions`, state: "ok" as const, firstBadAt: null })),
  ];
}

/** What the two gates read, handed in by a test, the store's and this server's otherwise. */
export interface AlertGateWorld {
  alertGroups: (productId: string) => Promise<AlertGroupReading[]>;
  cellName: (cellId: string) => Promise<string | null>;
  evalsIn: (cellId: string, since: string) => Promise<EvalSeen[]>;
  sessionWords: (sessionId: string | null) => Promise<string>;
}

/** The store's groups beside the cell-start watch's alerts, and the gateway's rows beside this server's runs. */
export async function storeAlertGateWorld(): Promise<AlertGateWorld> {
  const [{ listAlertGroupStates }, { cellStartAlerts }, { getCell, listCells, clientsOfCell }, { evalSendersInCell }, { liveEvalRuns }, { getSession }, { getTodo, getProduct }] = await Promise.all([
    import("../store/bound/alert-poll"),
    import("../cells/start-watch"),
    import("../store/bound/cells"),
    import("../store/bound/gateway-log"),
    import("../live-evals"),
    import("../store/bound/sessions"),
    import("../store/bound/products"),
  ]);
  return {
    alertGroups: async (productId) => {
      const product = await getProduct(productId);
      const cells = product ? await Promise.all((await listCells()).filter((c) => !c.forgottenAt).map(async (c) => ({ id: c.id, name: c.name, clientIds: (await clientsOfCell(c.id)).map((k) => k.id) }))) : [];
      return [
        ...(await listAlertGroupStates(productId)),
        // The watch keeps its alert in this server's memory, kept across a restart (AFK-4735): bad since it went up, and ok for every other cell serving the product's client.
        ...cellStartReadings(
          product?.clientId ?? "",
          cells,
          cellStartAlerts().map((a) => ({ id: a.alert!.id.slice("cell-start:".length), title: a.title, at: a.at })),
        ),
      ];
    },
    cellName: async (cellId) => (await getCell(cellId))?.name ?? null,
    evalsIn: async (cellId, since) => [
      ...liveEvalRuns()
        .filter((r) => r.cellId === cellId)
        .map((r) => ({ sessionId: r.sessionId, lastAt: r.startedAt, running: true })),
      ...(await evalSendersInCell(cellId, since)).map((r) => ({ ...r, running: false })),
    ],
    sessionWords: async (sessionId) => {
      if (!sessionId) return "an eval with no session";
      const s = await getSession(sessionId);
      const todo = s?.altitude === "todo" && s.attachId ? await getTodo(s.attachId) : null;
      return todo ? `${todo.ref}'s eval` : `session ${sessionId.slice(0, 8)}'s eval`;
    },
  };
}
