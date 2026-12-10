import { kube, ownNamespace } from "./cells/kube";
import { personMasker } from "./hub-log";
import { hubPeople, NO_PREVIOUS, podLog } from "./hub-pod-reads";
import { log } from "./log";
import { redactText, type Rules } from "./redaction";
import { currentRules } from "./redaction-rules";
import type { PodTerminated } from "./store/server-readings";

/**
 * Why the process before this one in its pod ended (AFK-6322), read once, by
 * a hub server that found that process ended with no stop mark: the
 * container's `lastState.terminated` from its own pod's status, and the
 * newest lines of its previous container's log. Kubernetes keeps both only
 * until the pod is replaced, which an install, a drain or the soak's restart
 * does within minutes, so the server keeps them on its readings' row.
 *
 * The server reads its own pod by name through a Role holding `get` on pods
 * alone, and the log through the `pods/log` right `read_hub_log` uses. Of
 * the pod it keeps the four exit fields and nothing else of its spec or
 * status. Each line is redacted with afk's rules as they are now and masked
 * for People as `read_hub_log` masks a line (`hub-log.ts`), and a line
 * either fails on is dropped; without the people to mask, no line is kept.
 * At most {@link LAST_LINES} lines and {@link LAST_LINES_BYTES} bytes, the
 * newest, on the Security lead's terms (AFK-13592).
 */

/** The previous container's newest lines kept, at most. */
export const LAST_LINES = 20;
/** The most bytes of them kept, the newest. */
export const LAST_LINES_BYTES = 4 * 1024;
/** The longest a single line is kept, so one long line can't take the whole of {@link LAST_LINES_BYTES}. */
export const LINE_CHARS = 1_000;
/** The longest a reason is kept: Kubernetes's are a word (OOMKilled, Error, Completed). */
const REASON_CHARS = 120;
/** How far back the previous container's log is read: it ended moments ago, so this only bounds the read. */
const LOG_SECONDS = 24 * 3_600;
/** The server's container in its pod (`deploy/hub/chart/templates/server.yaml`). */
export const SERVER_CONTAINER = "afk";

export interface PreviousEndDeps {
  /** The pod's object as the cluster's API answers it; null where it has none by that name. */
  pod(name: string): Promise<Record<string, unknown> | null>;
  /** The newest `tailLines` lines of the pod's server container's previous log, each led by its timestamp; empty where it has none. */
  previousLog(name: string, tailLines: number): Promise<string>;
  rules(): Promise<Rules>;
  people(): Promise<string[]>;
  warn(what: string, e: unknown): void;
}

export interface PreviousEnd {
  terminated: PodTerminated | null;
  lastLines: string[] | null;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const int = (n: unknown) => (Number.isSafeInteger(n) ? (n as number) : null);
const text = (t: unknown) => (typeof t === "string" && t.trim() ? t.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, REASON_CHARS) : null);

/** The server container's last termination in a pod's object: its exit code, reason, signal and end; null where it holds none. Pure, for the suite. */
export function terminatedOf(pod: Record<string, unknown> | null, container: string = SERVER_CONTAINER): PodTerminated | null {
  const statuses = (pod?.status as { containerStatuses?: unknown } | undefined)?.containerStatuses;
  if (!Array.isArray(statuses)) return null;
  const own = statuses.find((c) => c && typeof c === "object" && (c as { name?: unknown }).name === container) as { lastState?: { terminated?: Record<string, unknown> } } | undefined;
  const t = own?.lastState?.terminated;
  if (!t || typeof t !== "object") return null;
  const finished = typeof t.finishedAt === "string" && ISO_TIME.test(t.finishedAt) ? new Date(t.finishedAt).toISOString() : null;
  const out: PodTerminated = { exitCode: int(t.exitCode), reason: text(t.reason), signal: int(t.signal), finishedAt: finished };
  return Object.values(out).every((v) => v === null) ? null : out;
}

/** One line redacted and masked, cut to {@link LINE_CHARS}; null where either step fails, so the line is dropped, never kept as it came. */
function cleanLine(line: string, rules: Rules, mask: ReturnType<typeof personMasker>): string | null {
  try {
    return mask(redactText(line.slice(0, LINE_CHARS), rules).text).text;
  } catch {
    return null;
  }
}

/** A log's newest lines as the store may keep them: redacted, masked, a line either fails on dropped, each cut to {@link LINE_CHARS}, the newest within {@link LAST_LINES} and {@link LAST_LINES_BYTES}. Pure, for the suite. */
export function keptLines(raw: string, rules: Rules, people: string[]): string[] {
  const mask = personMasker(people);
  const clean = raw
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(-LAST_LINES)
    .map((l) => cleanLine(l, rules, mask))
    .filter((l) => l !== null);
  const kept: string[] = [];
  let bytes = 0;
  for (const line of clean.reverse()) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > LAST_LINES_BYTES) break;
    kept.push(line);
  }
  return kept.reverse();
}

/** The previous container's exit and last lines, each read apart: one that fails is null, and says why in the log. Never throws. */
export async function readPreviousEnd(pod: string, deps: PreviousEndDeps = LIVE): Promise<PreviousEnd> {
  const [terminated, lastLines] = await Promise.all([
    deps.pod(pod).then(
      (p) => terminatedOf(p),
      (e) => (deps.warn("the previous container's exit could not be read", e), null),
    ),
    (async () => {
      // Fail closed: without the rules and the people to mask, no line is kept.
      const [raw, rules, people] = await Promise.all([deps.previousLog(pod, LAST_LINES), deps.rules(), deps.people()]);
      const lines = keptLines(raw, rules, people);
      return lines.length > 0 ? lines : null;
    })().catch((e) => (deps.warn("the previous container's last lines could not be read", e), null)),
  ]);
  return { terminated, lastLines };
}

const LIVE: PreviousEndDeps = {
  pod: (name) => kube().get(`/api/v1/namespaces/${ownNamespace()}/pods/${encodeURIComponent(name)}`),
  previousLog: (name, tailLines) =>
    podLog(name, LOG_SECONDS, tailLines, SERVER_CONTAINER, true).catch((e: Error) => {
      if (NO_PREVIOUS.test(e.message)) return "";
      throw e;
    }),
  rules: () => currentRules(),
  people: hubPeople,
  warn: (what, e) => log.warn("server-readings", what, e),
};
