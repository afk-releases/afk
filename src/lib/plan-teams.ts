import type { Standing, StandingFacts } from "./standing";
import type { ListedTodo } from "./domain/todos";
import { requestSignalsFor } from "./requests/signal-read";
import { planWaitsWords } from "./requests/signal";
import { seesProduct, type Sight } from "./sight";
import type { PlanLead, PlanTodoState } from "./plan-rows";
import { waitOnAskWords, type PersonState } from "./domain/person-state";
import { personStates } from "./store/bound/teams";

/**
 * Plan's words for work waiting on another team (AFK-14299): a todo whose
 * open needs include a request, or a parked Do whose chain of waits ends at
 * one, says where that request stands ("waits on Payments platform · raised
 * 12 days ago"), and a Waiting row whose soonest outside need is a request
 * leads with the same words in place of its ref. Work waiting on an Ask
 * whose person has said where they stand reads the same way (AFK-14300):
 * "waits on Jo Bell · on it since Mon". Read once for the plan, and only
 * where its open work needs a request or an Ask.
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
  const allNeeds = all.flatMap((t) => of.needsOf(t));
  const needs = allNeeds.filter((n) => n.hold === "request");
  // The requests the work needs and those parked Dos' chains end at, in one read.
  const ends = all.flatMap((t) => of.facts.get(t.id)?.chain?.behind?.requestId ?? []);
  // And where each Ask it needs, or a chain ends at, has its person's word, in one read where there are any, beside it.
  const asks = [...allNeeds.filter((n) => n.hold === "ask").map((n) => n.id), ...all.flatMap((t) => of.facts.get(t.id)?.chain?.behind?.askId ?? [])];
  const [requests, states] = await Promise.all([
    requestSignalsFor([...needs.map((n) => n.id), ...ends], new Date(of.now)),
    asks.length > 0 ? personStates(asks) : new Map<string, PersonState>(),
  ]);
  const now = new Date(of.now);
  const wordsOf = (id: string): { words: string; stalled: boolean } | null => {
    const signal = requests.get(id);
    if (signal) {
      const words = planWaitsWords(signal, now);
      return words ? { words, stalled: signal.stalled } : null;
    }
    const asked = waitOnAskWords(states.get(id), now);
    return asked ? { words: `waits on ${asked}`, stalled: false } : null;
  };
  const byRef = new Map(allNeeds.flatMap((n) => (wordsOf(n.id) ? [[n.ref, wordsOf(n.id)!] as const] : [])));
  const sees = (productId: string) => seesProduct(of.sight, productId);
  const stateOn = (said: { words: string; stalled: boolean } | null, more: number): PlanTodoState | null => (said ? { kind: "team", ...said, more } : null);
  return {
    state: (t) => {
      const st = of.standing(t);
      if (st.kind === "activity") return st.yours && !of.live[t.ref] ? stateOn(chainEnd(t, of.facts, wordsOf, sees), 0) : null;
      return st.kind === "waiting" && st.on === "needs" ? needState(t, { needsOf: of.needsOf, wordsOf, sees, stateOn }) : null;
    },
    lead: (lead) => {
      const said = lead?.kind === "needs" && lead.ref ? byRef.get(lead.ref) : undefined;
      return said && lead?.kind === "needs" ? { ...lead, team: said } : lead;
    },
  };
}

/** What a parked Do's chain of waits ends at says, a request or an Ask, where the reader can see it, from the facts Activity reads. */
function chainEnd(t: ListedTodo, facts: Map<string, StandingFacts>, wordsOf: (id: string) => { words: string; stalled: boolean } | null, sees: (productId: string) => boolean): { words: string; stalled: boolean } | null {
  const behind = facts.get(t.id)?.chain?.behind;
  const id = behind?.requestId ?? behind?.askId;
  return id && sees(behind!.productId) ? wordsOf(id) : null;
}

/** A waiting todo's state where its first open need the reader can see is a request, or an Ask with its person's word, naming how many other open needs it has. */
function needState(
  t: ListedTodo,
  { needsOf, wordsOf, sees, stateOn }: {
    needsOf: (t: ListedTodo) => ListedTodo[];
    wordsOf: (id: string) => { words: string; stalled: boolean } | null;
    sees: (productId: string) => boolean;
    stateOn: (said: { words: string; stalled: boolean } | null, more: number) => PlanTodoState | null;
  },
): PlanTodoState | null {
  const needs = needsOf(t);
  const first = needs.find((n) => sees(n.productId) && wordsOf(n.id));
  return first ? stateOn(wordsOf(first.id), needs.length - 1) : null;
}
