import { requestEvents, requestsByIds, teamHeadsByIds } from "../store/bound/teams";
import { signalOf, type RequestSignal } from "./signal";

/**
 * Where each of these requests stands (AFK-14299), keyed by its todo's id,
 * with the linked todo of each one raised in a team's tracker: three
 * statements whatever their number, the requests, their raises and answers,
 * and their teams. An id that is no request is left out, so a caller can
 * hand in every need it holds and read back only the requests.
 */
export async function requestReadsFor(ids: readonly string[], now: Date = new Date()): Promise<{ signals: Map<string, RequestSignal>; linked: Map<string, string> }> {
  const signals = new Map<string, RequestSignal>();
  const linked = new Map<string, string>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { signals, linked };
  const requests = await requestsByIds(unique);
  if (requests.length === 0) return { signals, linked };
  const [events, teams] = await Promise.all([requestEvents(requests.map((r) => r.id)), teamHeadsByIds([...new Set(requests.map((r) => r.request.teamId))])]);
  const team = new Map(teams.map((t) => [t.id, t]));
  for (const r of requests) {
    const t = team.get(r.request.teamId);
    signals.set(r.id, signalOf(r, events.get(r.id) ?? { raises: [], answers: [] }, t ?? null, now));
    if (r.request.linkedTodoId) linked.set(r.id, r.request.linkedTodoId);
  }
  return { signals, linked };
}

/** Where each of these requests stands, by its todo's id: `requestReadsFor`'s signals alone. */
export async function requestSignalsFor(ids: readonly string[], now: Date = new Date()): Promise<Map<string, RequestSignal>> {
  return (await requestReadsFor(ids, now)).signals;
}
