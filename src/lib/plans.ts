import { planDesignsOfSessions } from "./store/bound/designs";
import { planDocsOfSessions } from "./store/bound/docs";

/**
 * A session's plans and the designs it made plans (AFK-1315, ADR 0089): what
 * the todos it filed are worked from. An epic owns no documents, so this is
 * where `read_todo`'s `filedBy` and `drawnBy`, an exploration's own reading,
 * and a Do's briefing all find the plan — one reading, so none of them can
 * disagree about what a session's plan is.
 *
 * Only what the session made its plan: a draft is still being worked out and
 * a record is an account of the pass, and neither is what a Do works inside.
 */
export interface SessionPlans {
  plans: { id: string; title: string }[];
  designs: { id: string; title: string }[];
}

export async function plansOf(sessionId: string): Promise<SessionPlans> {
  return (await plansOfSessions([sessionId])).get(sessionId)!;
}

/**
 * The same for many sessions, in one read of each kind whatever their number
 * (AFK-2118): what an epic's *Drawn by* reads for every session that filed a
 * member. Every session asked is in the map, with empty lists where it made
 * no plan.
 */
export async function plansOfSessions(sessionIds: string[]): Promise<Map<string, SessionPlans>> {
  const [docs, designs] = await Promise.all([planDocsOfSessions(sessionIds), planDesignsOfSessions(sessionIds)]);
  const named = (rows: { id: string; title: string }[] | undefined) => (rows ?? []).map((d) => ({ id: d.id, title: d.title }));
  return new Map(sessionIds.map((id) => [id, { plans: named(docs.get(id)), designs: named(designs.get(id)) }]));
}

/** The same, as a reader names it: each list only where it has anything in it. */
export function saidPlans({ plans, designs }: SessionPlans) {
  return {
    ...(plans.length > 0 ? { plans } : {}),
    ...(designs.length > 0 ? { designs } : {}),
  };
}
