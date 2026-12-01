import { BY_PLATFORM } from "./domain/todos";
import { getEpic } from "./store/bound/epics";
import { currentPlaceNext, getPlaceNext, placeNextsListing, redirectPlaceNext, reaskPlaceNext, requestPlaceNext, settlePlaceNext } from "./store/bound/place-next";
import { listProducts } from "./store/bound/products";
import { getProposal } from "./store/bound/proposals";
import { PLACE_NEXT_LABEL, PLACE_NEXT_WARNING_DAYS, placeNextRedrawing, type PlaceNext, type PlaceNextRow, type ProposalState } from "./domain/activity";
import { type Actor } from "./domain/jobs";
import { placeEpic, PlaceRefused, type EpicSpot } from "./place";
import { readOrders, type Orders } from "./order-read";
import { epicKey } from "./order";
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
 * product manager lists the next epics with `place_next`; a person's Place
 * in this order places the ready ones, and a Redirect has the product
 * manager rewrite and redraw the Roadmap. Both presses are a person's alone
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
  status: PlaceNextRowStatus;
}

/** The epic a row stands for: its own, or the one its accepted proposal led to. */
function rowEpicId(row: PlaceNextRow, proposalEpic: ReadonlyMap<string, string | null>): string | null {
  return row.epicId ?? (row.proposalId ? (proposalEpic.get(row.proposalId) ?? null) : null);
}

/**
 * Each row as it stands now: an epic ready to place or already placed, a
 * proposal still waiting for the person, or one rejected or withdrawn since,
 * which takes no place. Read against the order, so the pane says what Place
 * in this order would do.
 */
export async function placeNextRows(p: PlaceNext, order: ProductOrder | undefined): Promise<PlaceNextRowView[]> {
  const placedKeys = new Set((order?.rows ?? []).filter((r) => r.state === "placed").map((r) => r.key));
  return Promise.all(
    p.rows.map(async (row, i) => {
      const proposal = row.proposalId ? await getProposal(row.proposalId) : null;
      const epicId = row.epicId ?? proposal?.epicId ?? null;
      const epic = epicId ? await getEpic(epicId) : null;
      const status: PlaceNextRowStatus = epicId
        ? placedKeys.has(epicKey(epicId))
          ? "placed"
          : "ready"
        : proposal?.state === "open"
          ? "waits"
          : proposal?.state === "accepted"
            ? "waits"
            : "settled";
      return {
        ...row,
        position: i + 1,
        epic: epic ? { ref: epic.ref, title: epic.title } : null,
        proposal: proposal ? { id: proposal.id, title: proposal.title, state: proposal.state } : null,
        status,
      };
    }),
  );
}

/**
 * Where the row at `index` goes (AFK-1909's answer, 28 Oct 2026): just ahead
 * of the first row listed after it whose epic is in the order now, else the
 * end. Read so, a row keeps its place among its neighbours however much of
 * the order has finished and left it since the list was drawn.
 */
function spotAmong(rows: PlaceNextRow[], index: number, order: ProductOrder | undefined, proposalEpic: ReadonlyMap<string, string | null>): EpicSpot {
  const placed = new Set((order?.rows ?? []).filter((r) => r.state === "placed").map((r) => r.key));
  for (const later of rows.slice(index + 1)) {
    const id = rowEpicId(later, proposalEpic);
    if (id && placed.has(epicKey(id))) return { before: epicKey(id) };
  }
  return "end";
}

async function proposalEpics(rows: PlaceNextRow[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const r of rows) if (r.proposalId) out.set(r.proposalId, (await getProposal(r.proposalId))?.epicId ?? null);
  return out;
}

/**
 * Where an accepted proposal's epic goes when a What to place next listed it
 * (AFK-1952): ahead of the next listed epic still in the order, else the
 * end. Null where no list on its product names it, and AFK-1951's
 * `place_position` reading stands.
 */
export async function listedSpot(productId: string, proposalId: string): Promise<EpicSpot | null> {
  const list = (await placeNextsListing(productId, proposalId))[0];
  if (!list) return null;
  const index = list.rows.findIndex((r) => r.proposalId === proposalId);
  const order = (await readOrders()).byProduct.get(productId);
  return spotAmong(list.rows, index, order, await proposalEpics(list.rows));
}

/** The words a placed row's move carries, where it lands ahead of a row a person moved: the why their row shows. */
const PLACED_WHY = "the user placed it from What to place next, in its order";

export type PlaceNextActResult =
  | { ok: true; placeNext: PlaceNext; refused?: string[] }
  | { ok: false; status: 404 | 409; error: string };

/**
 * A person's Place in this order: each ready row placed, in the listed
 * order, ahead of the next listed epic already in the order, else at the
 * end; a row already placed is left where it is, since a person may have
 * dragged it. The rows read as the product manager's placing (AFK-1909's
 * answer), so the person's own drags keep precedence. A row whose proposal
 * still waits takes its place on Accept (`listedSpot`). It settles the item.
 */
export async function placeInThisOrder(productId: string, id: string, by: Actor | null): Promise<PlaceNextActResult> {
  const p = await getPlaceNext(id);
  if (!p || p.productId !== productId) return { ok: false, status: 404, error: "no such What to place next on this product" };
  if (p.state !== "open") return { ok: false, status: 409, error: "this What to place next was already settled" };
  const proposalEpic = await proposalEpics(p.rows);
  const placed: string[] = [];
  const waiting: string[] = [];
  const refused: string[] = [];
  for (const [i, row] of p.rows.entries()) {
    const epicId = rowEpicId(row, proposalEpic);
    if (!epicId) {
      const proposal = row.proposalId ? await getProposal(row.proposalId) : null;
      if (proposal?.state === "open" || proposal?.state === "accepted") waiting.push(proposal.title);
      continue;
    }
    const order = (await readOrders()).byProduct.get(productId);
    if (order?.rows.some((r) => r.key === epicKey(epicId) && r.state === "placed")) continue;
    const epic = await getEpic(epicId);
    try {
      const result = await placeEpic(BY_PLATFORM, productId, epicId, spotAmong(p.rows, i, order, proposalEpic), PLACED_WHY);
      if (result.placed || result.moved) placed.push(epic?.ref ?? epicId);
    } catch (e) {
      if (!(e instanceof PlaceRefused)) throw e;
      refused.push(`${epic?.ref ?? epicId}: ${e.message}`);
    }
  }
  const settled = await settlePlaceNext(id, "placed", { by, placed, waiting, note: refused.length > 0 ? `Not placed: ${refused.join("; ")}` : null });
  if (!settled) return { ok: false, status: 409, error: "this What to place next was already settled" };
  const { nudgeTick } = await import("./ready-sweep");
  nudgeTick();
  return { ok: true, placeNext: settled, ...(refused.length > 0 ? { refused } : {}) };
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
