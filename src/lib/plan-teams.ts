import type { Standing, StandingFacts } from "./standing";
import type { ListedTodo } from "./domain/todos";
import type { RequestSignal } from "./domain/requests";
import { requestSignalsFor } from "./requests/signal-read";
import { planWaitsWords } from "./requests/signal";
import { seesProduct, type Sight } from "./sight";
import type { PlanLead, PlanTodoState } from "./plan-rows";

/**
 * Plan's words for work waiting on another team (AFK-14299): a todo whose
 * open needs include a request, or a parked Do whose chain of waits ends at
 * one, says where that request stands ("waits on Payments platform · raised
 * 12 days ago"), and a Waiting row whose soonest outside need is a request
 * leads with the same words in place of its ref. Read once for the plan,
 * and only where its open work needs a request.
 */
export interface PlanTeams {
  /** The todo's state where it waits on a team the reader can see, else null for the plan's own reading. */
  state: (t: ListedTodo) => PlanTodoState | null;
  /** A Waiting row's lead, with its team's words where its soonest need is a request. */
  lead: (lead: PlanLead | null) => PlanLead | null;
}

export async function planTeams(
  all: readonly ListedTodo[],
  of: { needsOf: (t: ListedTodo) => ListedTodo[]; standing: (t: ListedTodo) => Standing; facts: Map<string, StandingFacts>; sight: Sight; now: number; live: Record<string, unknown> },
): Promise<PlanTeams> {
  const needs = all.flatMap((t) => of.needsOf(t)).filter((n) => n.hold === "request");
  // The requests the work needs and those parked Dos' chains end at, in one read.
  const ends = all.flatMap((t) => of.facts.get(t.id)?.chain?.behind?.requestId ?? []);
  const requests = await requestSignalsFor([...needs.map((n) => n.id), ...ends], new Date(of.now));
  const byRef = new Map(needs.flatMap((n) => (requests.has(n.id) ? [[n.ref, requests.get(n.id)!] as const] : [])));
  const sees = (productId: string) => seesProduct(of.sight, productId);
  const stateOn = (signal: RequestSignal | null | undefined, more: number): PlanTodoState | null => {
    const words = signal ? planWaitsWords(signal, new Date(of.now)) : null;
    return words ? { kind: "team", words, stalled: signal!.stalled, more } : null;
  };
  return {
    state: (t) => {
      const st = of.standing(t);
      if (st.kind === "activity") return st.yours && !of.live[t.ref] ? stateOn(chainEnd(t, of.facts, requests, sees), 0) : null;
      return st.kind === "waiting" && st.on === "needs" ? needState(t, { needsOf: of.needsOf, requests, sees, stateOn }) : null;
    },
    lead: (lead) => {
      const signal = lead?.kind === "needs" && lead.ref ? byRef.get(lead.ref) : undefined;
      const words = signal ? planWaitsWords(signal, new Date(of.now)) : null;
      return words && lead?.kind === "needs" ? { ...lead, team: { words, stalled: signal!.stalled } } : lead;
    },
  };
}

/** The request a parked Do's chain of waits ends at, where the reader can see it, from the facts Activity reads. */
function chainEnd(t: ListedTodo, facts: Map<string, StandingFacts>, requests: Map<string, RequestSignal>, sees: (productId: string) => boolean): RequestSignal | null {
  const behind = facts.get(t.id)?.chain?.behind;
  return behind?.requestId && sees(behind.productId) ? (requests.get(behind.requestId) ?? null) : null;
}

/** A waiting todo's state where its first open need the reader can see is a request, naming how many other open needs it has. */
function needState(
  t: ListedTodo,
  { needsOf, requests, sees, stateOn }: {
    needsOf: (t: ListedTodo) => ListedTodo[];
    requests: Map<string, RequestSignal>;
    sees: (productId: string) => boolean;
    stateOn: (signal: RequestSignal | undefined, more: number) => PlanTodoState | null;
  },
): PlanTodoState | null {
  const needs = needsOf(t);
  const first = needs.find((n) => requests.has(n.id) && sees(n.productId));
  return first ? stateOn(requests.get(first.id), needs.length - 1) : null;
}
