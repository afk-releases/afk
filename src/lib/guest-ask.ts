import type { Todo } from "./domain/todos";
import { ownStatePart, type PersonState } from "./domain/person-state";

/**
 * An Ask as a Guest it is assigned to reads it (AFK-14304, the Security
 * standard's *Scopes*): the item whole (its title, body, steps, when it is
 * due and the answers given on it), its product's name, and of the work
 * waiting on it only each title and product as plain words, on the
 * products of its own client and never where that client keeps its
 * products apart. Nothing else of the todo: no epic, filer, owner, session,
 * check or wait.
 */
export interface GuestAsk {
  todo: Todo;
  product: string;
  unblocks: { title: string; product: string }[];
  /** Where the client keeps its products apart, the waiting work counted, not named. */
  hidden: number;
  /** Where they said they stand on it, On it, where it is their own word (AFK-14300); absent otherwise, since any other names someone. */
  person?: PersonState;
}

/** The todo with only what a Guest reads of their own Ask kept; every other field empty. */
export function guestTodo(t: Todo): Todo {
  return {
    id: t.id,
    ref: t.ref,
    productId: t.productId,
    title: t.title,
    body: t.body,
    state: t.state,
    outcome: t.outcome,
    creator: null,
    creatorSessionId: null,
    filerPart: null,
    kind: null,
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    rankedAt: t.createdAt,
    closedAt: t.closedAt,
    onActivityAt: null,
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    acceptance: null,
    hold: t.hold,
    holdAction: t.holdAction,
    askSteps: t.askSteps,
    askDue: t.askDue,
    holdCheck: null,
    issue: null,
    askWorking: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: t.sentBackAt,
    sentBackReason: t.sentBackReason,
    sentBackStep: t.sentBackStep,
    sentBackBy: t.sentBackBy,
    askRaisedAt: t.askRaisedAt,
    askTicks: t.askTicks,
    askTicksRewrite: t.askTicksRewrite,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    owner: null,
    accountId: null,
    filer: null,
  };
}

/** A Guest's own Ask, read for its pane: null where it isn't there. The gate has already decided it is theirs (`guestOwns`). */
export async function guestAsk(id: string, readerId: string | null = null): Promise<GuestAsk | null> {
  const [{ getTodo, listProductNames }, { needsForTodos }, { listClients }] = await Promise.all([
    import("./store/bound/products"),
    import("./store/bound/needs"),
    import("./store/bound/clients"),
  ]);
  const todo = await getTodo(id);
  if (!todo || todo.hold !== "ask") return null;
  const [products, edges, clients] = await Promise.all([listProductNames(), needsForTodos([todo.id]), listClients()]);
  const own = products.find((p) => p.id === todo.productId);
  const apart = clients.find((c) => c.id === own?.clientId)?.productsApart === true;
  const unblocks: GuestAsk["unblocks"] = [];
  let hidden = 0;
  for (const w of edges.get(todo.id)?.neededBy ?? []) {
    if (w.state !== "open") continue;
    const p = products.find((x) => x.id === w.productId);
    // Only work on the products of the Ask's own client, and never where it keeps them apart (AFK-14302's bounds).
    if (!apart && p && p.clientId === own?.clientId) unblocks.push({ title: w.title, product: p.name });
    else hidden++;
  }
  return { todo: guestTodo(todo), product: own?.name ?? "", unblocks, hidden, ...(await ownState(todo.id, readerId)) };
}

/** Where the Guest said they stand on their Ask (AFK-14300): On it, their own word alone, with nothing of a block, a telling or afk's writing. */
async function ownState(todoId: string, readerId: string | null): Promise<Pick<GuestAsk, "person">> {
  if (!readerId) return {};
  const { personStates } = await import("./store/bound/teams");
  return ownStatePart((await personStates([todoId])).get(todoId), readerId);
}
