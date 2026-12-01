import { BY_PLATFORM } from "./domain/todos";
import { getEpic } from "./store/bound/epics";
import { currentPlaceNext, getPlaceNext, placeNextsListing, recordPlaced, redirectPlaceNext, reaskPlaceNext, requestPlaceNext, settlePlaceNext } from "./store/bound/place-next";
import { getTodo, listProducts } from "./store/bound/products";
import { getProposal } from "./store/bound/proposals";
import { PLACE_NEXT_LABEL, PLACE_NEXT_WARNING_DAYS, placeNextRedrawing, type PlaceNext, type PlaceNextHeld, type PlaceNextRow, type ProposalState } from "./domain/activity";
import { type Actor } from "./domain/jobs";
import { epicIntoMilestone, placeEpic, placeMilestone, PlaceRefused, type EpicSpot } from "./place";
import { applyMilestones, heldAlready } from "./place-next-milestones";
import { journeysOnProduct } from "./store/bound/journeys";
import { readOrders, type Orders } from "./order-read";
import { epicKey, isMilestone, milestoneKey } from "./order";
import { runOutOf, type RunOut } from "./order-horizon";
import { moneyWait } from "./money-wait";
import { roleWakes } from "./role-wakes";
import { placeNextRedirectMessage, placeNextTask } from "./wakes";
import { isProofSessionPerson } from "./proof-session";
import type { ClockSpec } from "./clock";
import type { PlatformText } from "./platform-text";
import type { ProductOrder } from "./order";
import { log } from "./log";

/**
 * What to place next (AFK-1952, P3 of AFK-1909's plan): the roadmap slide
 * and the reminder in one. A sweep asks the product manager for it once a
 * product's placed order runs out within `PLACE_NEXT_WARNING_DAYS`; the
 * product manager lists the next epics with `place_next`, each row naming
 * its milestone (AFK-12526); a person's Place in this order adds and
 * changes the milestones it carries and puts the ready epics into theirs,
 * and a Redirect has the product manager rewrite the roadmap and prepare it
 * again. Both presses are a person's alone
 * (`notAPersonRefusal`), since one leads to placing work and the other
 * records their words.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How a row reads in the pane and to the product manager. */
export type PlaceNextRowStatus = "ready" | "placed" | "waits" | "settled";

export interface PlaceNextRowView extends PlaceNextRow {
  position: number;
  epic: { ref: string; title: string } | null;
  proposal: { id: string; title: string; state: ProposalState } | null;
  /** The Plan milestone the row names, by ref and its title now (AFK-12526); null on one the item adds, and on a row of free text. */
  plan: { ref: string; title: string } | null;
  status: PlaceNextRowStatus;
}

/** The epic a row stands for: its own, or the one its accepted proposal led to. */
function rowEpicId(row: PlaceNextRow, proposalEpic: ReadonlyMap<string, string | null>): string | null {
  return row.epicId ?? (row.proposalId ? (proposalEpic.get(row.proposalId) ?? null) : null);
}

/** The Plan milestone a row names (AFK-12526): its own, or the one an added milestone became; null on a row of free text, and on one naming an added milestone not filed yet. */
function rowMilestoneId(row: PlaceNextRow, added: ReadonlyMap<string, string>): string | null {
  if (row.milestoneId) return row.milestoneId;
  return row.addsMilestone ? (added.get(row.milestone) ?? null) : null;
}

/** Whether a row's epic is placed: its own row, or, held by the milestone the row names, that milestone's (AFK-12526). */
function epicPlaced(epicId: string, milestoneId: string | null, order: ProductOrder | undefined): boolean {
  const placed = (key: string) => (order?.rows ?? []).some((r) => r.key === key && r.state === "placed");
  if (placed(epicKey(epicId))) return true;
  const ownRow = (order?.rows ?? []).some((r) => r.key === epicKey(epicId));
  return milestoneId !== null && !ownRow && placed(milestoneKey(milestoneId));
}

/** How a row stands: its epic ready or placed, or its proposal waiting, or settled since. */
function rowStatus(epicId: string | null, proposal: { state: ProposalState } | null, placed: boolean): PlaceNextRowStatus {
  if (epicId) return placed ? "placed" : "ready";
  return proposal?.state === "open" || proposal?.state === "accepted" ? "waits" : "settled";
}

/**
 * Each row as it stands now: an epic ready to place or already placed, a
 * proposal still waiting for the person, or one rejected or withdrawn since,
 * which takes no place; with the Plan milestone it names, as it is titled
 * now. Read against the order, so the pane says what Place in this order
 * would do.
 */
export async function placeNextRows(p: PlaceNext, order: ProductOrder | undefined): Promise<PlaceNextRowView[]> {
  const added = addedIdsOf(p);
  return Promise.all(p.rows.map((row, i) => rowView(row, i, { order, added })));
}

/** One row as it stands now, its place in the list counted from 1. */
async function rowView(row: PlaceNextRow, i: number, read: { order: ProductOrder | undefined; added: ReadonlyMap<string, string> }): Promise<PlaceNextRowView> {
  const proposal = await readIf(row.proposalId, getProposal);
  const epicId = row.epicId ?? proposal?.epicId ?? null;
  const milestoneId = rowMilestoneId(row, read.added);
  return {
    ...row,
    position: i + 1,
    epic: refAndTitle(await readIf(epicId, getEpic)),
    proposal: proposal ? { id: proposal.id, title: proposal.title, state: proposal.state } : null,
    plan: refAndTitle(await readIf(milestoneId, getTodo)),
    status: rowStatus(epicId, proposal, epicId !== null && epicPlaced(epicId, milestoneId, read.order)),
  };
}

/** A record read by its id, where there is one. */
async function readIf<T>(id: string | null, read: (id: string) => Promise<T | null | undefined>): Promise<T | null> {
  return id ? ((await read(id)) ?? null) : null;
}

/** A todo's or an epic's ref and title, as a row names it. */
function refAndTitle(x: { ref: string; title: string } | null): { ref: string; title: string } | null {
  return x ? { ref: x.ref, title: x.title } : null;
}

/**
 * What Place in this order would leave out now (AFK-12526): an added
 * milestone whose title Plan's open milestones hold, and a new journey whose
 * title the product holds. The product's journeys are read only where a
 * milestone brings a new one.
 */
export async function placeNextHeld(p: PlaceNext, orders: Orders): Promise<PlaceNextHeld> {
  if (p.state !== "open" || p.milestones.length === 0) return { milestones: [], journeys: [] };
  const open = [...orders.todos.values()].filter((t) => t.productId === p.productId && isMilestone(t)).map((t) => ({ title: t.title, ref: t.ref }));
  const fresh = p.milestones.some((m) => m.journeys.some((j) => !j.ref));
  const journeys = fresh ? (await journeysOnProduct(p.productId)).filter((j) => j.state !== "retired") : [];
  return heldAlready(p.milestones, open, journeys);
}

/**
 * Where the row at `index` goes (AFK-1909's answer, 28 Oct 2026): just ahead
 * of the first row listed after it whose epic, or whose milestone (AFK-12526),
 * is in the order now, else the end. Read so, a row keeps its place among its
 * neighbours however much of the order has finished and left it since the
 * list was drawn. `self` is the key placed, which no later row lands it ahead of.
 */
function spotAmong(rows: PlaceNextRow[], index: number, read: SpotReading): EpicSpot {
  const placed = new Set((read.order?.rows ?? []).filter((r) => r.state === "placed").map((r) => r.key));
  for (const later of rows.slice(index + 1)) {
    const at = laterKeys(later, read).find((k) => k !== read.self && placed.has(k));
    if (at) return { before: at };
  }
  return "end";
}

/** What `spotAmong` reads a row's neighbours against: the order, the epics accepted proposals led to, the milestones added ones became, and the key placed. */
interface SpotReading {
  order: ProductOrder | undefined;
  proposalEpic: ReadonlyMap<string, string | null>;
  added?: ReadonlyMap<string, string>;
  self?: string | null;
}

/** The keys a later row stands at in the order: its milestone's, then its epic's. */
function laterKeys(row: PlaceNextRow, read: SpotReading): string[] {
  const milestone = rowMilestoneId(row, read.added ?? new Map());
  const id = rowEpicId(row, read.proposalEpic);
  return [...(milestone ? [milestoneKey(milestone)] : []), ...(id ? [epicKey(id)] : [])];
}

async function proposalEpics(rows: PlaceNextRow[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const r of rows) if (r.proposalId) out.set(r.proposalId, (await getProposal(r.proposalId))?.epicId ?? null);
  return out;
}

/** The Plan milestone each added milestone of a placed item became, by the title its rows name. */
function addedIdsOf(p: PlaceNext): Map<string, string> {
  return new Map(Object.entries(p.applied?.milestoneOf ?? {}));
}

/**
 * Where an accepted proposal's epic goes when a What to place next listed it
 * (AFK-1952): ahead of the next listed epic still in the order, else the
 * end, and since AFK-12526 into the milestone its row names, where that
 * milestone is on Plan: an added one only once Place in this order filed it.
 * Null where no list on its product names it, and AFK-1951's
 * `place_position` reading stands.
 */
export async function listedSpot(productId: string, proposalId: string): Promise<{ spot: EpicSpot; milestoneId: string | null } | null> {
  const list = (await placeNextsListing(productId, proposalId))[0];
  if (!list) return null;
  const index = list.rows.findIndex((r) => r.proposalId === proposalId);
  const order = (await readOrders()).byProduct.get(productId);
  const added = addedIdsOf(list);
  const milestoneId = rowMilestoneId(list.rows[index], added);
  const proposalEpic = await proposalEpics(list.rows);
  return { spot: spotAmong(list.rows, index, { order, proposalEpic, added, self: milestoneId ? milestoneKey(milestoneId) : null }), milestoneId };
}

/** The words a placed row's move carries, where it lands ahead of a row a person moved: the why their row shows. */
const PLACED_WHY = "the user placed it from What to place next, in its order";

/**
 * Put an epic into its milestone and, where the milestone is not placed,
 * place the milestone at `spot` (AFK-12526): the first epic a milestone
 * waiting for work receives brings it onto Plan just ahead of where that
 * epic would have gone. The platform's, as the product manager's placing.
 */
export async function intoItsMilestone(productId: string, epicId: string, milestoneId: string, spot: EpicSpot): Promise<boolean> {
  await epicIntoMilestone(BY_PLATFORM, productId, epicId, milestoneId);
  const order = (await readOrders()).byProduct.get(productId);
  if (order?.rows.some((r) => r.key === milestoneKey(milestoneId) && r.state === "placed")) return false;
  const placed = await placeMilestone(BY_PLATFORM, productId, milestoneId, spot, PLACED_WHY);
  return placed.placed;
}


export type PlaceNextActResult =
  | { ok: true; placeNext: PlaceNext; refused?: string[] }
  | { ok: false; status: 404 | 409; error: string };

/**
 * One ready row placed (AFK-12526): its epic into the milestone the row
 * names, the milestone placed where it waits for work; or, on a row of free
 * text an item prepared before, the epic placed as a row of its own. A row
 * already placed is left where it is, since a person may have dragged it.
 * Returns whether anything moved.
 */
async function placeRow(productId: string, epicId: string, milestoneId: string | null, spot: EpicSpot): Promise<boolean> {
  if (milestoneId) {
    await intoItsMilestone(productId, epicId, milestoneId, spot);
    return true;
  }
  const order = (await readOrders()).byProduct.get(productId);
  if (order?.rows.some((r) => r.key === epicKey(epicId) && r.state === "placed")) return false;
  const result = await placeEpic(BY_PLATFORM, productId, epicId, spot, PLACED_WHY);
  return result.placed || result.moved;
}

/** What Place in this order reads each row against: the product, the rows in order, the epics accepted proposals led to, and the milestones added ones became. */
interface Listing {
  productId: string;
  rows: PlaceNextRow[];
  proposalEpic: ReadonlyMap<string, string | null>;
  added: ReadonlyMap<string, string>;
}

/** A row with no epic yet: its proposal still waiting for the person, which goes in on Accept, or nothing. */
async function waitingOf(row: PlaceNextRow): Promise<{ waiting: string } | Record<string, never>> {
  const proposal = await readIf(row.proposalId, getProposal);
  return proposal?.state === "open" || proposal?.state === "accepted" ? { waiting: proposal.title } : {};
}

/** One listed row on Place in this order: its epic placed, its proposal still waiting, or refused with the reason; nothing where neither moved. */
async function placeListed(listing: Listing, i: number): Promise<{ placed: string } | { waiting: string } | { refused: string } | Record<string, never>> {
  const row = listing.rows[i];
  const epicId = rowEpicId(row, listing.proposalEpic);
  if (!epicId) return await waitingOf(row);
  const ref = (await getEpic(epicId))?.ref ?? epicId;
  const milestoneId = rowMilestoneId(row, listing.added);
  try {
    const order = (await readOrders()).byProduct.get(listing.productId);
    const spot = spotAmong(listing.rows, i, { order, proposalEpic: listing.proposalEpic, added: listing.added, self: milestoneId ? milestoneKey(milestoneId) : null });
    return (await placeRow(listing.productId, epicId, milestoneId, spot)) ? { placed: ref } : {};
  } catch (e) {
    if (!(e instanceof PlaceRefused)) throw e;
    return { refused: `${ref}: ${e.message}` };
  }
}

/**
 * A person's Place in this order. Claimed first: the item settles as placed
 * in one conditional write, so a second press applies nothing (AFK-12526).
 * Then, from the item as stored, the milestones it adds or changes and
 * their journeys (`applyMilestones`), and each ready row, in the listed
 * order, its epic put into the milestone its row names and that milestone
 * placed just ahead of the next listed one already in the order, else at
 * the end. The rows read as the product manager's placing (AFK-1909's
 * answer), so the person's own drags keep precedence. A row whose proposal
 * still waits goes into its milestone on Accept (`listedSpot`). What it
 * did is recorded on the item for History.
 */
export async function placeInThisOrder(productId: string, id: string, by: Actor | null): Promise<PlaceNextActResult> {
  const p = await getPlaceNext(id);
  if (!p || p.productId !== productId) return { ok: false, status: 404, error: "no such What to place next on this product" };
  if (p.state !== "open") return { ok: false, status: 409, error: "this What to place next was already settled" };
  const claimed = await settlePlaceNext(id, "placed", { by });
  if (!claimed) return { ok: false, status: 409, error: "this What to place next was already settled" };
  const applied = await applyMilestones(claimed, await readOrders(), by);
  const listing: Listing = { productId, rows: p.rows, proposalEpic: await proposalEpics(p.rows), added: new Map(Object.entries(applied.milestoneOf)) };
  const placed: string[] = [];
  const waiting: string[] = [];
  const refused: string[] = [];
  for (const i of p.rows.keys()) {
    const done = await placeListed(listing, i);
    if ("placed" in done) placed.push(done.placed);
    if ("waiting" in done) waiting.push(done.waiting);
    if ("refused" in done) refused.push(done.refused);
  }
  const note = refused.length > 0 ? `Not placed: ${refused.join("; ")}` : null;
  const settled = (await recordPlaced(id, { placed, waiting, applied, note })) ?? claimed;
  const { nudgeTick } = await import("./ready-sweep");
  nudgeTick();
  return { ok: true, placeNext: settled, ...(refused.length > 0 ? { refused } : {}) };
}

/** The note a kick-off's withdrawal leaves on the item, which History shows. */
export const KICK_OFF_WITHDRAW_NOTE = "a kick-off you finished since changed the roadmap, so it comes again, prepared against Plan as the kick-off left it";

/**
 * A kick-off wins over a What to place next prepared before it (AFK-12526,
 * plan Verify F3): as its end is reached, an open one on the product is
 * withdrawn and a fresh one asked for with the same run-out, which the
 * close prepares against Plan as it leaves it. One still preparing is left
 * alone, since the close's preparing answers it. Whether it withdrew one.
 */
export async function withdrawForKickOff(productId: string): Promise<boolean> {
  const current = await currentPlaceNext(productId);
  if (current?.state !== "open") return false;
  if (!(await settlePlaceNext(current.id, "withdrawn", { note: KICK_OFF_WITHDRAW_NOTE }))) return false;
  await requestPlaceNext(productId, current.runOutAt, current.perDay);
  return true;
}

/** Words to the product manager about What to place next: told where it is live, or woken with them. */
async function tellProductManager(
  productId: string,
  message: PlatformText,
  event: { type: string; payload: Record<string, unknown> },
  waitsForMoney: boolean,
) {
  return roleWakes.tell({ roleOf: { productId, job: "product_manager" } }, async () => ({ message, event }), {
    ifAway: "wake",
    wake: { label: PLACE_NEXT_LABEL, title: PLACE_NEXT_LABEL, attended: false, waitsForMoney },
  });
}

/**
 * A person's Redirect: their words on the version shown, handed to the
 * product manager, which rewrites and redraws the Roadmap and prepares the
 * list again. Proof session's on a fixture board (AFK-9887), with the ref of
 * the session whose steps pressed in `pressedBy`, is told as its own.
 */
export async function redirectPlaceNextAsPerson(productId: string, id: string, note: string, by: Actor | null, pressedBy: string | null = null): Promise<PlaceNextActResult> {
  const before = await getPlaceNext(id);
  if (!before || before.productId !== productId) return { ok: false, status: 404, error: "no such What to place next on this product" };
  const redirected = await redirectPlaceNext(id, note, by);
  if (!redirected) return { ok: false, status: 409, error: "this What to place next was settled, or this version already redirected, since you opened it" };
  // A person's press never waits for money (AFK-1909's plan, Derived).
  await tellProductManager(productId, placeNextRedirectMessage(before.version, note, !!pressedBy), {
    type: "place_next_redirected",
    payload: { placeNextId: id, version: before.version, note, ...(pressedBy ? { pressedBy } : {}) },
  }, false);
  return { ok: true, placeNext: redirected };
}

/* ---------------------------------------------------------------------------
 * The run-out sweep.
 * ------------------------------------------------------------------------- */

/** Half an hour: a run-out measured in days needs no tighter clock, and a wake is one ask. */
export const PLACE_NEXT_SWEEP_MS = 30 * 60 * 1000;

/** A preparing one the product manager never prepared is asked for again after a day. */
export const PLACE_NEXT_REASK_MS = DAY_MS;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface PlaceNextWorld {
  orders: () => Promise<Orders>;
  runOut: (order: ProductOrder, orders: Orders, now: number) => Promise<RunOut>;
  moneyWait: (productId: string, now: number, orders: () => Promise<Orders>) => Promise<string | null>;
  ask: (productId: string, message: PlatformText, event: { type: string; payload: Record<string, unknown> }) => Promise<{ refused?: string }>;
}

const managerWorld: PlaceNextWorld = {
  orders: readOrders,
  runOut: runOutOf,
  moneyWait,
  ask: async (productId, message, event) => {
    const r = await tellProductManager(productId, message, event, true);
    return "refused" in r ? { refused: String(r.refused) } : {};
  },
};

/** Whether a run-out falls within the warning: due now, or already past. */
export function withinWarning(runOutAt: string | null, now: number): boolean {
  return runOutAt !== null && Date.parse(runOutAt) - now <= PLACE_NEXT_WARNING_DAYS * DAY_MS;
}

/**
 * One tick: each active product whose product manager is on, whose placed
 * order runs out within the warning, and which has no What to place next
 * open, has its product manager asked for one. One redirected and never
 * redrawn for a day has its Redirect told again. A product with no pace yet,
 * or nothing placed, has no run-out (`runOutOf`), so no warning. The wake is
 * scheduled work, so it waits while money is tight (AFK-1948), and is tried
 * again next tick. One asked for and never prepared is asked again after a
 * day. What it asked, and why it skipped, is its return, which the suite reads.
 */
export async function sweepPlaceNext(now: Date, world: PlaceNextWorld = managerWorld, log: (msg: string) => void = () => {}) {
  const at = now.getTime();
  const products = (await listProducts("active")).filter((p) => p.rolesOn.includes("product_manager"));
  if (products.length === 0) return { asked: [] as string[], skipped: [] as { productId: string; why: string }[] };
  const orders = await world.orders();
  const asked: string[] = [];
  const skipped: { productId: string; why: string }[] = [];
  for (const product of products) {
    try {
      const current = await currentPlaceNext(product.id);
      if (current?.state === "open") {
        // A Redirect the product manager never redrew (its wake refused, or
        // its session lost) leaves the item out of Needs you with nobody on
        // it: after a day, its words go to the product manager again.
        const redirect = current.redirects.at(-1);
        if (!redirect || !placeNextRedrawing(current)) continue;
        const since = Math.max(Date.parse(redirect.at), Date.parse(current.requestedAt));
        if (at - since < PLACE_NEXT_REASK_MS) continue;
        await reaskPlaceNext(current.id, now);
        // Proof session's Redirect is told again as its own (AFK-9887), by its record's identity, and drawn as its own: the sweep holds no ref to carry.
        const proof = await isProofSessionPerson(redirect.by?.id);
        const r = await world.ask(product.id, placeNextRedirectMessage(current.version, redirect.note, proof), {
          type: "place_next_redirected",
          payload: { placeNextId: current.id, version: current.version, note: redirect.note, ...(proof ? { proofSession: true } : {}) },
        });
        if (r.refused) skipped.push({ productId: product.id, why: r.refused });
        else asked.push(product.id);
        continue;
      }
      if (current && at - Date.parse(current.requestedAt) < PLACE_NEXT_REASK_MS) continue;
      const order = orders.byProduct.get(product.id);
      if (!order) continue;
      const runOut = await world.runOut(order, orders, at);
      if (!withinWarning(runOut.at, at)) continue;
      const money = await world.moneyWait(product.id, at, async () => orders);
      if (money) {
        skipped.push({ productId: product.id, why: money });
        continue;
      }
      const record = current ?? (await requestPlaceNext(product.id, runOut.at, runOut.perDay, now));
      if (!record) continue;
      if (current) await reaskPlaceNext(current.id, now, runOut.at, runOut.perDay);
      const r = await world.ask(product.id, placeNextTask(runOut.at!, runOut.perDay), {
        type: "place_next_asked",
        payload: { placeNextId: record.id, runOutAt: runOut.at },
      });
      if (r.refused) {
        // Nobody will prepare it: put it back, so the next tick asks again.
        if (!current) await settlePlaceNext(record.id, "withdrawn", { note: `the product manager could not be woken: ${r.refused}` });
        skipped.push({ productId: product.id, why: r.refused });
        continue;
      }
      asked.push(product.id);
    } catch (e) {
      log(`the place-next sweep failed on ${product.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { asked, skipped };
}

export const placeNextClock: ClockSpec = {
  name: "place-next sweep",
  everyMs: PLACE_NEXT_SWEEP_MS,
  tick: (now) => sweepPlaceNext(now, managerWorld, log.said("place-next")),
};
