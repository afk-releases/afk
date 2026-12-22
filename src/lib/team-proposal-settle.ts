import type { Actor } from "./domain/jobs";
import type { TeamDraft, TeamPerson, TeamProposal } from "./domain/teams";
import type { Todo } from "./domain/todos";
import { log } from "./log";
import type { PlatformText } from "./platform-text";
import { teamProposalSettledMessage } from "./wakes";

/**
 * How a proposed team settles (AFK-14771, part M of AFK-14150's plan): what
 * a person changed of it before adding it, the proposal an add settles, Don't
 * add it…, and telling the session that proposed it. `team-proposals.ts`
 * stores proposals; this settles them.
 */

/** The event a settled proposal writes on the asking session, which its transcript draws as the presser's answer. */
export const TEAM_SETTLED_EVENT = "team_proposal_settled";

/** What a person added in place of a proposal, as the Add a team dialog sends it. */
export interface AddedTeam {
  name: string;
  people: TeamPerson[];
  holder: Actor | null;
  /** The products it runs, by name. */
  products: string[];
}

/** One of a team's people as a line says them: "Ken Ito, security engineer". */
const said = (p: TeamPerson) => (p.role ? `${p.name}, ${p.role}` : p.name);

/** A person's key across a proposal and the team added in its place: their name, whatever its case. */
const keyOf = (p: TeamPerson) => p.name.trim().toLowerCase();

/**
 * What a person changed of a proposal before adding it, a line each, as
 * the settled pane and the transcript say them: "Who holds it: Jo Bell,
 * where ACME-170 proposed Sam Okafor", "Their people: Ken Ito, security
 * engineer, added". None where it was added as proposed.
 */
export function teamChanges(draft: TeamDraft, added: AddedTeam, ref: string): string[] {
  const lines: string[] = [];
  if (added.name.trim() !== draft.name.trim()) lines.push(`Name: ${added.name.trim()}, where ${ref} proposed ${draft.name}`);
  if ((added.holder?.id ?? null) !== (draft.holder?.id ?? null)) lines.push(`Who holds it: ${added.holder?.name ?? "nobody"}, where ${ref} proposed ${draft.holder?.name ?? "nobody"}`);
  lines.push(...peopleChanges(draft.people, added.people, ref));
  if (added.products.length > 0) lines.push(`Runs: ${added.products.join(", ")}`);
  return lines;
}

/** What changed of a proposal's people: each added, each whose name or role changed, then each taken out. */
function peopleChanges(proposed: TeamPerson[], added: TeamPerson[], ref: string): string[] {
  const lines = added.flatMap((p) => {
    const was = proposed.find((d) => keyOf(d) === keyOf(p));
    if (!was) return [`Their people: ${said(p)}, added`];
    return said(was).trim() === said(p).trim() ? [] : [`Their people: ${said(p)}, where ${ref} proposed ${said(was)}`];
  });
  const gone = proposed.filter((d) => !added.some((p) => keyOf(p) === keyOf(d)));
  return [...lines, ...gone.map((d) => `Their people: ${said(d)}, taken out`)];
}

/** A team as the Add a team dialog sends it, by ids. */
export interface TeamToAdd {
  name: string;
  people: TeamPerson[];
  holderPersonId: string | null;
  productIds: readonly string[];
}

/**
 * The proposal an add settles (AFK-14771): its id and what the person
 * changed of it, or why it can't be settled, as the route answers: one
 * that isn't the client's, or that someone settled since it opened.
 */
export async function proposalToAdd(clientId: string, proposalId: string, team: TeamToAdd): Promise<{ id: string; changes: string[] } | { refused: string; status: 404 | 409 }> {
  const [{ getTeamProposal }, { getPerson }, { listProductNames }] = await Promise.all([import("./store/bound/teams"), import("./store/bound/people"), import("./store/bound/products")]);
  const p = await getTeamProposal(proposalId);
  if (!p || p.clientId !== clientId) return { refused: "There is no such proposed team at this client.", status: 404 };
  if (p.state !== "open") return { refused: "Someone settled this proposal since you opened it, so nothing was added.", status: 409 };
  const holder = team.holderPersonId ? await getPerson(team.holderPersonId) : null;
  const names = new Map((await listProductNames()).map((x) => [x.id, x.name]));
  const added: AddedTeam = { name: team.name, people: team.people, holder: holder ? { id: holder.id, name: holder.name } : null, products: team.productIds.map((id) => names.get(id) ?? id) };
  return { id: p.id, changes: teamChanges(p.draft, added, await proposerRef(p)) };
}

/** Tell a proposal's asker how it settled, once its press has written (AFK-14771), outside the request. */
export async function tellAdded(proposalId: string): Promise<void> {
  try {
    const p = await (await import("./store/bound/teams")).getTeamProposal(proposalId);
    if (p && p.state !== "open") await tellSettled(p);
  } catch (e) {
    log.error("team-proposals", `proposal ${proposalId}'s settling wasn't told to its asker: ${(e as Error).message}`);
  }
}

/** The ref a proposal's settled lines name its asker by: its todo's or its session's, else "the session". */
export async function proposerRef(p: Pick<TeamProposal, "sessionId" | "todoId">): Promise<string> {
  const [{ getSession }, { getTodo }] = await Promise.all([import("./store/bound/sessions"), import("./store/bound/products")]);
  const todo = p.todoId ? await getTodo(p.todoId) : null;
  if (todo) return todo.ref;
  return (await getSession(p.sessionId))?.ref ?? "the session";
}

/**
 * Don't add it… (AFK-14771): settle an open proposal of the client's as
 * not added, with the person's reason where they gave one; its route tells
 * the asker outside the request (`tellAdded`). Null where it isn't the
 * client's or was settled since it opened.
 */
export async function declineTeamProposal(clientId: string, id: string, reason: string | null, by: Actor | null): Promise<TeamProposal | null> {
  const { settleTeamProposal, getTeamProposal } = await import("./store/bound/teams");
  if (!(await settleTeamProposal(id, clientId, { state: "not_added", by, reason }))) return null;
  return await getTeamProposal(id);
}

/** The words a settled proposal tells its asker. */
export function settledMessage(p: TeamProposal): PlatformText {
  return teamProposalSettledMessage({ name: p.draft.name, added: p.state !== "not_added", by: p.settledBy?.name ?? null, reason: p.reason, changes: p.changes });
}

/** A told word: its platform text and the event it writes. */
type Told = { message: PlatformText; event: { type: string; payload: unknown } };

/**
 * Tell a settled proposal's asker how it settled (AFK-14771): the event on
 * the asking session, which its transcript draws as the presser's answer,
 * and the words to the session where it hears them. A live session hears
 * them in its turn; a parked Do has them saved for its revive; nothing else
 * is revived to hear them. A tell that fails is logged: the settling stands.
 */
export async function tellSettled(p: TeamProposal): Promise<void> {
  const payload = { proposalId: p.id, name: p.draft.name, outcome: p.state, ...(p.settledBy ? { by: p.settledBy } : {}), ...(p.reason ? { reason: p.reason } : {}), ...(p.changes.length ? { changes: p.changes } : {}) };
  const told: Told = { message: settledMessage(p), event: { type: TEAM_SETTLED_EVENT, payload } };
  try {
    const heard = p.todoId ? await tellDo(p.todoId, p.sessionId, told) : await tellSession(p.sessionId, told);
    if (!heard) await (await import("./session-events")).appendEvent(p.sessionId, TEAM_SETTLED_EVENT, payload);
  } catch (e) {
    log.error("team-proposals", `${p.draft.name}'s settling wasn't told to its asker: ${(e as Error).message}`);
  }
}

/**
 * Tell the Do on the asking todo where it is live; save the words for a
 * parked one's revive, without stamping it due. Whether the asking session
 * itself heard them, its event written by the tell.
 */
async function tellDo(todoId: string, sessionId: string, told: Told): Promise<boolean> {
  const [{ reachRun }, { getTodo }, { saveDoMessage }] = await Promise.all([import("./reach-run"), import("./store/bound/products"), import("./store/bound/do-messages")]);
  const todo: Todo | null = await getTodo(todoId);
  if (todo?.state !== "open") return false;
  const reached = await reachRun.reach({ doOf: todo }, async () => [told], { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "leave" });
  const heard = "told" in reached ? reached.told : "held" in reached ? reached.held : null;
  if (heard) return heard.id === sessionId;
  if (todo.onActivityAt) await saveDoMessage(todo.id, null, told.message, told.event);
  return false;
}

/** Tell any other asking session only where it is live now. Whether it heard them. */
async function tellSession(sessionId: string, told: Told): Promise<boolean> {
  const [{ reachRun }, { getSession }, { liveSessions }, { isLiveStatus }] = await Promise.all([import("./reach-run"), import("./store/bound/sessions"), import("./live-sessions"), import("./domain/sessions")]);
  const live = liveSessions.live.get(sessionId);
  if (!live || !isLiveStatus(live.status)) return false;
  const record = await getSession(sessionId);
  if (!record) return false;
  const reached = await reachRun.reach({ session: record }, async () => [told], { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle" });
  return "told" in reached || "held" in reached;
}
