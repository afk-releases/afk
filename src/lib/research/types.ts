/**
 * The research session's shapes (AFK-1007, T6 of AFK-988's plan), shared by
 * the server, the store and the research pod's worker. Erasable TypeScript
 * only: the pod's runner runs it with node's own type stripping.
 */

/** One source the answer rests on. */
export interface ResearchSource {
  url: string;
  title?: string;
}

/** One fetch the research session made, as the parent's transcript shows it. */
export interface ResearchFetch {
  kind: "fetch" | "search" | "browser" | "curl";
  /** The URL, the search's query, or one URL the command names. */
  target: string;
  /** Whether it was answered; null where nothing in the call's result says (a curl that wrote no outcome line, AFK-1812). */
  ok: boolean | null;
}

/** What a research request came back with, before the server records it. */
export interface ResearchOutcome {
  answer: string;
  sources: ResearchSource[];
  fetches: ResearchFetch[];
  /** The research session's own messages, trimmed, for the Security lead's review. */
  transcript: unknown[];
  costUsd: number;
  modelUsage: Record<string, unknown> | null;
  /** The CLI session to resume for the next request, so a parent's research stays one conversation. */
  cliSessionId: string | null;
  error?: string;
}

export type ResearchVerdict = "answered" | "refused" | "failed";
/** Which check refused a request before anything ran. */
export type ResearchStage = "size" | "redaction" | "judge";

/** One research request, as the store keeps it. */
export interface ResearchRun {
  id: string;
  sessionId: string;
  at: string;
  question: string;
  verdict: ResearchVerdict;
  stage: ResearchStage | null;
  reason: string | null;
  answer: string | null;
  sources: ResearchSource[];
  fetches: ResearchFetch[];
  transcript: unknown[];
  model: string | null;
  /** `local`, or the cell's id. */
  place: string | null;
  /** The research pod's own id, which its gateway log rows name as their session; null off-cell. */
  podId: string | null;
  memoryBytes: number | null;
  costUsd: number;
  ms: number | null;
}

export type NewResearchRun = Omit<ResearchRun, "at"> & { at?: string };

/** A store row as a run. JSON columns may come back parsed or as text. */
export function researchRunOf(r: Record<string, unknown>): ResearchRun {
  const json = <T>(v: unknown, fallback: T): T => {
    if (v === null || v === undefined) return fallback;
    if (typeof v === "string") {
      try {
        return JSON.parse(v) as T;
      } catch {
        return fallback;
      }
    }
    return v as T;
  };
  const at = r.at instanceof Date ? r.at.toISOString() : String(r.at);
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    at,
    question: String(r.question),
    verdict: r.verdict as ResearchVerdict,
    stage: (r.stage as ResearchStage | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    answer: (r.answer as string | null) ?? null,
    sources: json<ResearchSource[]>(r.sources, []),
    fetches: json<ResearchFetch[]>(r.fetches, []),
    transcript: json<unknown[]>(r.transcript, []),
    model: (r.model as string | null) ?? null,
    place: (r.place as string | null) ?? null,
    podId: (r.pod_id as string | null) ?? null,
    memoryBytes: r.memory_bytes === null || r.memory_bytes === undefined ? null : Number(r.memory_bytes),
    costUsd: Number(r.cost_usd ?? 0),
    ms: r.ms === null || r.ms === undefined ? null : Number(r.ms),
  };
}

/** A run as the store's insert takes it: the JSON columns as text. */
export function researchRowOf(run: NewResearchRun): Record<string, unknown> {
  return {
    id: run.id,
    session_id: run.sessionId,
    at: run.at ?? new Date().toISOString(),
    question: run.question,
    verdict: run.verdict,
    stage: run.stage,
    reason: run.reason,
    answer: run.answer,
    sources: JSON.stringify(run.sources),
    fetches: JSON.stringify(run.fetches),
    transcript: JSON.stringify(run.transcript),
    model: run.model,
    place: run.place,
    pod_id: run.podId,
    memory_bytes: run.memoryBytes,
    cost_usd: run.costUsd,
    ms: run.ms,
  };
}
