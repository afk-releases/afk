import type { Cell, CellEvent, CellPodState, CellReadArgs, CellReadKind, CellReadResult } from "./cells/types";
import { cleaningPause, MAX_BYTES, personMasker } from "./hub-log";
import { redactText, type Rules } from "./redaction";

/**
 * A cell's own log, its clients' events and pod state, and the cluster's
 * system pods, as product afk's sessions read them (AFK-7221, on the
 * Security lead's terms, AFK-7189). The hub reaches no cell's cluster, so it
 * asks the cell's agent (`cell-read`), which reads as its own service
 * account, reduces each pod to a fixed list of fields and masks every other
 * client's names before anything leaves the cell. Here, as `hub-log.ts`
 * does for the hub's own log, afk's redaction rules as they are now take
 * the secrets out of every text, and People is masked; a text either errors
 * on is withheld and counted in `dropped`. The text filter runs on the text
 * as it would be returned.
 */

/**
 * The cluster's system namespaces `read_cell` reads, through the fence's two
 * Roles (AFK-7221): the agent keeps the same list (`CELL_READS_SYSTEM` in
 * cell-agent/templates.mts), and a test pins the two and the chart's Roles.
 */
export const CELL_READ_SYSTEM = ["kube-system", "external-secrets"] as const;

export const MAX_MINUTES = 24 * 60;
export const MAX_ITEMS = 500;
/** Lines the agent reads from each container, newest kept: the window's older ones aren't read, and the answer's `unread` names each container that reached it. */
export const SCAN_LINES = 5_000;

export interface CellReadAsk {
  cell: string;
  read: CellReadKind;
  namespace?: string;
  pod?: string;
  minutes?: number;
  lines?: number;
  grep?: string;
}

export interface CellReadDeps {
  /** The cells joined to this hub. */
  cells(): Promise<Cell[]>;
  /** Ask a cell's agent for the read. */
  ask(cellId: string, args: CellReadArgs): Promise<CellReadResult>;
  rules(): Promise<Rules>;
  /** Every person's name, email, issuer and subject, push endpoint and tailnet login afk holds. */
  people(): Promise<string[]>;
}

export interface CellReadAnswer {
  cell: string;
  read: CellReadKind;
  namespaces: string[];
  lines?: string[];
  events?: CellEvent[];
  pods?: CellPodState[];
  /** How many matched beyond what `lines` and the byte cap let through, oldest dropped. */
  cut: number;
  /**
   * What a log read left unread, where it left anything (AFK-8984): `lines`
   * the cell read past its most and never sent, whether they matched or not,
   * and `containers` each `pod/container` whose scan stopped at
   * `SCAN_LINES`, so its older lines in the window weren't read.
   */
  unread?: { lines: number; containers: string[] };
  redacted: number;
  /** Names the cell masked as another client's, and People masked here. */
  masked: number;
  dropped: number;
  errors: CellReadResult["errors"];
}

const clamp = (n: number | undefined, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Math.round(n ?? d)));

/** A joined cell by its id or its name, case-blind; a cell with no agent, or forgotten, is no cell to read. */
export function cellNamed(cells: Cell[], name: string): Cell {
  const live = cells.filter((c) => c.kind === "hosted" && !c.forgottenAt);
  const want = name.trim().toLowerCase();
  const cell = live.find((c) => c.id === name.trim() || c.name.toLowerCase() === want);
  if (!cell) throw new Error(`no cell joined to this hub is named ${JSON.stringify(name)}: ${live.map((c) => c.name).join(", ") || "none has joined"}`);
  return cell;
}

/**
 * A pod's name, namespace and, for a kube-system pod, its labels (AFK-10921),
 * each through `clean` as every other text is; null where any of them fails.
 */
function cleanPod(p: CellPodState, clean: (text: string) => string | null): CellPodState | null {
  const name = clean(p.name);
  const namespace = clean(p.namespace);
  if (name === null || namespace === null) return null;
  if (!p.labels) return { ...p, name, namespace };
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.labels)) {
    const key = clean(String(k));
    const value = clean(String(v));
    if (key === null || value === null) return null;
    labels[key] = value;
  }
  return { ...p, name, namespace, labels };
}

/** `clean` for a text that may be absent: null stays null, and a text `clean` withholds is false. */
const orWithheld = (clean: (text: string) => string | null) => (text: string | null): string | null | false => (text === null ? null : (clean(text) ?? false));

/** The newest `lines` of what matched, within the byte cap. */
function newest<T>(items: T[], lines: number): { kept: T[]; cut: number } {
  const kept: T[] = [];
  let bytes = 0;
  for (let i = items.length - 1; i >= 0 && kept.length < lines; i--) {
    const size = Buffer.byteLength(typeof items[i] === "string" ? (items[i] as string) : JSON.stringify(items[i])) + 1;
    if (bytes + size > MAX_BYTES) break;
    bytes += size;
    kept.push(items[i]);
  }
  return { kept: kept.reverse(), cut: items.length - kept.length };
}

export async function readCell(ask: CellReadAsk, readerClientId: string, deps: CellReadDeps): Promise<CellReadAnswer> {
  const minutes = clamp(ask.minutes, 1, MAX_MINUTES, 60);
  const lines = clamp(ask.lines, 1, MAX_ITEMS, 100);
  const grep = ask.grep?.trim().toLowerCase() || null;
  if (ask.read === "pod-log") {
    if (!ask.namespace || !(CELL_READ_SYSTEM as readonly string[]).includes(ask.namespace)) throw new Error(`a pod's log is read only in ${CELL_READ_SYSTEM.join(" and ")}, never in a client's namespace: name one as namespace`);
    if (!ask.pod) throw new Error("a pod's log names its pod: read pods first");
  }
  const cell = cellNamed(await deps.cells(), ask.cell);
  // Fail closed (AFK-4102): without the people to mask, nothing is asked.
  const [rules, people] = await Promise.all([deps.rules(), deps.people()]);
  const mask = personMasker(people);
  const got = await deps.ask(cell.id, {
    read: ask.read,
    readerClientId,
    ...(ask.namespace ? { namespace: ask.namespace } : {}),
    ...(ask.pod ? { pod: ask.pod } : {}),
    sinceSeconds: minutes * 60,
    tailLines: SCAN_LINES,
  });

  let redacted = 0;
  let masked = Number(got.masked) || 0;
  let dropped = 0;
  /** A text as it goes out, or null where the redactor or the masking errored on it. */
  const clean = (text: string): string | null => {
    try {
      const r = redactText(text, rules);
      const m = mask(r.text);
      redacted += r.count;
      masked += m.count;
      return m.text;
    } catch {
      return null;
    }
  };
  const cleanOr = orWithheld(clean);
  const pause = cleaningPause();
  const matches = (...texts: (string | null)[]) => !grep || texts.some((t) => t !== null && t.toLowerCase().includes(grep));

  const errors = (got.errors ?? []).flatMap((e) => {
    const where = clean(String(e.where));
    const error = clean(String(e.error));
    return where === null || error === null ? (dropped++, []) : [{ where, error }];
  });
  const namespaces = (got.namespaces ?? []).map((n) => clean(String(n)) ?? "[withheld]");
  const base = { cell: cell.name, read: ask.read, namespaces, errors };

  if (ask.read === "agent-log" || ask.read === "pod-log") {
    const out: string[] = [];
    for (const l of got.lines ?? []) {
      await pause();
      const c = clean(String(l));
      if (c === null) dropped++;
      else if (matches(c)) out.push(c);
    }
    const { kept, cut } = newest(out, lines);
    const containers = (got.scanFull ?? []).flatMap((c) => {
      const named = clean(String(c));
      return named === null ? (dropped++, []) : [named];
    });
    const unread = Math.max(0, Math.round(Number(got.cut) || 0));
    return { ...base, lines: kept, cut, ...(unread || containers.length ? { unread: { lines: unread, containers } } : {}), redacted, masked, dropped };
  }
  if (ask.read === "events") {
    const out: CellEvent[] = [];
    for (const e of got.events ?? []) {
      await pause();
      const parts = [cleanOr(e.namespace), cleanOr(e.name), cleanOr(e.reason), cleanOr(e.message)];
      if (parts.some((p) => p === false)) {
        dropped++;
        continue;
      }
      const [namespace, name, reason, message] = parts as (string | null)[];
      const event = { ...e, namespace: namespace ?? "", name, reason, message: message ?? "" };
      if (matches(event.kind, name, event.type, reason, message)) out.push(event);
    }
    const { kept, cut } = newest(out, lines);
    return { ...base, events: kept, cut, redacted, masked, dropped };
  }
  const out: CellPodState[] = [];
  for (const p of got.pods ?? []) {
    await pause();
    const pod = cleanPod(p, clean);
    if (pod === null) dropped++;
    else if (matches(pod.name, pod.namespace, p.phase, p.reason, p.node, p.priorityClass, ...p.containers.flatMap((c) => [c.name, c.reason, c.lastReason]))) out.push(pod);
  }
  const { kept, cut } = newest(out, lines);
  return { ...base, pods: kept, cut, redacted, masked, dropped };
}
