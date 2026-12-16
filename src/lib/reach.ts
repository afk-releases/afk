import { getProduct, getTodo } from "./store/bound/products";
import { callerInputs, reachInputs, recordAfkRead } from "./store/bound/reach";
import { getSession } from "./store/bound/sessions";
import type { AfkReadKind } from "./domain/clients";
import { isPlatformProduct } from "./history/reach";

/**
 * Reach (AFK-993, T13 of AFK-988's plan; ADR 0074): what a session's product
 * may read and edit of the board's work beyond its own.
 *
 * - **Its own product,** always.
 * - **Its client's other products,** unless the client keeps them apart
 *   (`clients.products_apart`, on the client's Settings).
 * - **What a grant opens:** another client's (or a kept-apart sibling's)
 *   document, route to data or whole product, given by that client. Only a
 *   whole-product grant that says so edits.
 * - **afk's own sessions** (product afk's) read everything under the shared
 *   hub's terms, and every read of another client's work goes in that
 *   client's log; they edit another client's todos and documents only where
 *   an afk session filed them, which is logged too.
 *
 * Filing a todo onto any list stays open (`add_todo`). Naming a product
 * (`list_products`, `list_clients`) names only what the caller reads, plus
 * afk's own product so any session can file a defect it finds in afk
 * (AFK-3831), and a need's end is one the caller reads (`callerSees`). A call with no session behind it — the
 * user's own, through the sign-in gate, or the front door — is not held here.
 * A session reading the M5's disk, or the loopback front door, is not either:
 * those close with pods (AFK-815).
 */

/** Who a call is made by, and what that reaches. */
export type Caller =
  | { kind: "anyone" }
  | {
      kind: "session";
      sessionId: string;
      /** The session's product; null for a client session. */
      productId: string | null;
      clientId: string;
      /** A session on product afk, reading under the shared hub's terms. */
      platform: boolean;
      /** Products whose work it reads. */
      read: Set<string>;
      /** Products whose todos and documents it edits. */
      edit: Set<string>;
      /** Documents a document grant opens to it. */
      documents: Set<string>;
      /** Routes to data its grants open, as `<product id>/<route>`. */
      routes: Set<string>;
    };

export const ANYONE: Caller = { kind: "anyone" };

/**
 * A piece of work, by the product or client it is under. A product's client is
 * looked up only where a decision needs it (afk's log, a refusal), so a read
 * within reach costs no statement for it.
 */
export interface Place {
  productId: string | null;
  /** Required where `productId` is null. */
  clientId?: string;
}

/** A place's client, looked up from its product where it was not given. */
async function clientOf(place: Place): Promise<string | null> {
  if (place.clientId) return place.clientId;
  return place.productId ? ((await getProduct(place.productId))?.clientId ?? null) : null;
}

/** The owner of a document or a design, as the store names one. */
export type Owner =
  | { productId: string }
  | { clientId: string }
  | { todoId: string }
  | { sessionId: string };

/**
 * The caller a session is: its product (a Do's is its todo's), its client and
 * what those reach, read in one statement. No session id is anyone. An id the
 * board does not know reaches what the surface's own product does, where the
 * surface was built for one (`ownProductId`), and otherwise nothing.
 */
export async function callerFor(sessionId: string | null | undefined, ownProductId?: string): Promise<Caller> {
  if (!sessionId) return ANYONE;
  return callerOf(sessionId, (await callerInputs(sessionId)) ?? (ownProductId ? await reachInputs(ownProductId) : null));
}

/**
 * The products a product's own sessions read by right — its own, its
 * client's others unless kept apart, and its whole-product grants — without
 * the hub's terms: what its briefing may name (AFK-1494).
 */
export async function productReads(productId: string): Promise<Set<string>> {
  return callerOf("", await reachInputs(productId)).read;
}

/**
 * Whether a product's sessions may edit another client's todos (AFK-14265),
 * as `mayEdit` decides: afk's own, which edit what an afk session filed, or
 * one a whole-product grant that edits opens another client's product to.
 * Its briefing then says a parked Do there hears them (`PARKED_ACROSS_RULE`).
 */
export async function editsAcross(productId: string): Promise<boolean> {
  const inputs = await reachInputs(productId);
  if (!inputs) return false;
  const caller = callerOf("", inputs);
  if (caller.platform) return true;
  const own = new Set([productId, ...inputs.siblings]);
  return [...caller.edit].some((id) => !own.has(id));
}

/**
 * The products whose roles a product's sessions may put a question to
 * (AFK-2426): its own, and its client's others unless kept apart. A grant
 * to read is no licence to ask, so grants open none. Null for afk's own
 * product, whose sessions ask every product's roles as they read every
 * product, each ask logged where its client sees it (`routeAcross`).
 */
export async function askableProducts(productId: string): Promise<Set<string> | null> {
  const inputs = await reachInputs(productId);
  if (!inputs) return new Set();
  if (isPlatformProduct(inputs)) return null;
  return new Set([productId, ...(inputs.apart ? [] : inputs.siblings)]);
}

function callerOf(sessionId: string, inputs: Awaited<ReturnType<typeof callerInputs>>): Caller & { kind: "session" } {
  if (!inputs) {
    return { kind: "session", sessionId, productId: null, clientId: "", platform: false, read: new Set(), edit: new Set(), documents: new Set(), routes: new Set() };
  }
  // A client session spans its client's products, kept apart or not.
  const near = inputs.productId !== null && inputs.apart ? [] : inputs.siblings;
  const read = new Set([...(inputs.productId ? [inputs.productId] : []), ...near]);
  const edit = new Set(read);
  const documents = new Set<string>();
  const routes = new Set<string>();
  for (const g of inputs.grants) {
    if (g.width === "product" && g.productId) {
      read.add(g.productId);
      if (g.edit) edit.add(g.productId);
    } else if (g.width === "document" && g.documentId) {
      documents.add(g.documentId);
    } else if (g.width === "route" && g.productId && g.route) {
      routes.add(`${g.productId}/${g.route}`);
    }
  }
  return {
    kind: "session",
    sessionId,
    productId: inputs.productId,
    clientId: inputs.clientId,
    platform: inputs.productId !== null && isPlatformProduct(inputs),
    read,
    edit,
    documents,
    routes,
  };
}

async function sessionPlace(session: { altitude: string; attachId: string }): Promise<Place | null> {
  if (session.altitude === "client") return { productId: null, clientId: session.attachId };
  if (session.altitude === "product") return productPlace(session.attachId);
  const todo = await getTodo(session.attachId);
  return todo ? productPlace(todo.productId) : null;
}

async function productPlace(productId: string): Promise<Place | null> {
  return { productId };
}

/** Where an owner's work is: a todo's product, a session's own place. */
export async function placeOf(owner: Owner): Promise<Place | null> {
  if ("productId" in owner) return productPlace(owner.productId);
  if ("clientId" in owner) return { productId: null, clientId: owner.clientId };
  if ("todoId" in owner) {
    const todo = await getTodo(owner.todoId);
    return todo ? productPlace(todo.productId) : null;
  }
  const session = await getSession(owner.sessionId);
  return session ? sessionPlace(session) : null;
}

/**
 * What a log line says, and of which kind. `later`, honoured by `mayEdit`
 * alone (`mayRead` writes at once), takes the line's write instead of
 * writing it, for a caller to run once the act it records has happened
 * (AFK-13493).
 */
export interface Note {
  what: string;
  kind?: AfkReadKind;
  detail?: string | null;
  later?: (() => Promise<void>)[];
}

/** Whether the caller reads this place without the hub's terms: its own, a sibling's, a grant's. */
function readsByRight(caller: Caller & { kind: "session" }, place: Place, documentId?: string): boolean {
  if (place.productId !== null) return caller.read.has(place.productId);
  if (place.clientId !== undefined && place.clientId === caller.clientId) return true;
  return documentId !== undefined && caller.documents.has(documentId);
}

/**
 * Whether a listing may name this product to the caller (AFK-3831): one it
 * reads by right, and afk's own, so any client's session can still file a
 * defect it finds in afk. afk's own sessions, and a call with no session
 * behind it, are named every product.
 */
export function namesProduct(caller: Caller, product: { id: string; slug: string }): boolean {
  if (caller.kind === "anyone" || caller.platform) return true;
  return caller.read.has(product.id) || isPlatformProduct(product);
}

/**
 * Whether the caller may read a piece of work, logging afk's read of another
 * client's into that client's log. `documentId` lets a document grant open a
 * document by its id, wherever it sits.
 */
export async function mayRead(caller: Caller, place: Place | null, note: Note, documentId?: string): Promise<boolean> {
  if (caller.kind === "anyone") return true;
  if (!place) return false;
  if (readsByRight(caller, place, documentId)) return true;
  if (documentId !== undefined && caller.documents.has(documentId)) return true;
  if (!caller.platform) return false;
  const clientId = await clientOf(place);
  if (!clientId) return false;
  if (clientId !== caller.clientId) {
    await recordAfkRead({ sessionId: caller.sessionId, clientId, kind: note.kind ?? "read", what: note.what, detail: note.detail });
  }
  return true;
}

/**
 * Whether the caller may edit (or close, or move) a piece of work: its own
 * product's, a sibling's, a whole-product grant's that edits, or — for afk's
 * own sessions — what an afk session filed, logged where its client sees it.
 * `creatorSessionId` is the session that filed it, where one did.
 */
export async function mayEdit(caller: Caller, place: Place | null, note: Note, creatorSessionId?: string | null): Promise<boolean> {
  if (caller.kind === "anyone") return true;
  if (!place) return false;
  if (place.productId !== null ? caller.edit.has(place.productId) : place.clientId !== undefined && place.clientId === caller.clientId) return true;
  if (!caller.platform || !creatorSessionId) return false;
  const filer = await callerFor(creatorSessionId);
  if (filer.kind !== "session" || !filer.platform) return false;
  const clientId = await clientOf(place);
  if (!clientId) return false;
  if (clientId !== caller.clientId) {
    await logOrHold(note, () => recordAfkRead({ sessionId: caller.sessionId, clientId, kind: "edit", what: note.what }));
  }
  return true;
}

/** Writes a log line now, or holds its write on `note.later` for the caller to run once the act has happened (AFK-13493). */
async function logOrHold(note: Note, write: () => Promise<void>): Promise<void> {
  if (note.later) note.later.push(write);
  else await write();
}

/** What a session is told when its reach stops short of a piece of work. */
export function reachRefusal(what: string, write = false): string {
  return write
    ? `${what} is outside what this session may change: it is another client's, or a sibling's whose client keeps its products apart, and no grant lets this product edit it. Its owner can give an editing grant on the Settings of its client; filing a todo onto its list (add_todo) stays open.`
    : `${what} is outside what this session may read: it is another client's, or a sibling's whose client keeps its products apart, and no grant opens it to this product. Its owner can give a grant on the Settings of its client; filing a todo onto its list (add_todo) stays open.`;
}

/** Read a place or say why not. */
export async function requireRead(caller: Caller, place: Place | null, note: Note, documentId?: string): Promise<void> {
  if (!(await mayRead(caller, place, note, documentId))) throw new Error(reachRefusal(note.what.replace(/^\w+ /, "")));
}

/** Edit a place or say why not. */
export async function requireEdit(caller: Caller, place: Place | null, note: Note, creatorSessionId?: string | null): Promise<void> {
  if (!(await mayEdit(caller, place, note, creatorSessionId))) throw new Error(reachRefusal(note.what.replace(/^\w+ /, ""), true));
}

/**
 * The products a caller reads without the hub's terms, for a search to filter
 * by in SQL; null where it reads everything (anyone, or afk's own sessions,
 * whose reads are logged per hit instead).
 */
export function readableProducts(caller: Caller): string[] | null {
  if (caller.kind === "anyone" || caller.platform) return null;
  return [...caller.read];
}

/**
 * Whether a grant opens `route` on `productId` to the reading product's
 * sessions (AFK-993): what a declared tool serving a route to another
 * client's data asks before it runs. A product's own routes need no grant.
 */
export async function grantAllows(readerProductId: string, productId: string, route: string): Promise<boolean> {
  if (readerProductId === productId) return true;
  const inputs = await reachInputs(readerProductId);
  if (!inputs) return false;
  return inputs.grants.some(
    (g) => (g.width === "route" && g.productId === productId && g.route === route) || (g.width === "product" && g.productId === productId),
  ) || (!inputs.apart && inputs.siblings.includes(productId));
}

/** A row's owner, from the four owner columns a document and a design carry. */
export function ownerOfRow(r: {
  productId: string | null;
  clientId: string | null;
  todoId: string | null;
  sessionId: string | null;
}): Owner | null {
  if (r.productId) return { productId: r.productId };
  if (r.clientId) return { clientId: r.clientId };
  if (r.todoId) return { todoId: r.todoId };
  if (r.sessionId) return { sessionId: r.sessionId };
  return null;
}

/** A row's place, through its owner. */
export async function placeOfRow(r: Parameters<typeof ownerOfRow>[0]): Promise<Place | null> {
  const owner = ownerOfRow(r);
  return owner ? placeOf(owner) : null;
}

/**
 * The hits of a search the caller reaches, in order. afk's own sessions keep
 * every hit, and each other client a search found work of gets one log line.
 */
export async function reachableHits<T extends Parameters<typeof ownerOfRow>[0] & { id: string; title: string }>(
  caller: Caller,
  hits: T[],
  what: string,
): Promise<T[]> {
  if (caller.kind === "anyone") return hits;
  const kept: T[] = [];
  const foreign = new Map<string, string[]>();
  for (const hit of hits) {
    const place = await placeOfRow(hit);
    if (!place) continue;
    if (readsByRight(caller, place, hit.id) || caller.documents.has(hit.id)) {
      kept.push(hit);
    } else if (caller.platform) {
      kept.push(hit);
      const clientId = await clientOf(place);
      if (clientId) foreign.set(clientId, [...(foreign.get(clientId) ?? []), `"${hit.title}"`]);
    }
  }
  if (caller.kind === "session") {
    for (const [clientId, titles] of foreign) {
      await recordAfkRead({ sessionId: caller.sessionId, clientId, kind: "read", what: `${what}, finding ${titles.join(", ")}` });
    }
  }
  return kept;
}
