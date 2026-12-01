import { BY_PLATFORM } from "./domain/todos";
import { openFirstDraft } from "./open-first-draft";
import { claimAskedForTell, claimLikelihoodTell, deliveryLeadEvents, dueScoredHolds, dueUpkeepExpiries, getDeliveryLeadState, stampDeliveryLead, unstampDeliveryLead } from "./store/bound/delivery-lead";
import { getProduct, listProducts } from "./store/bound/products";
import { expireUpkeepTodo, holdScoredTodo } from "./store/bound/todo-writes";
import type { DeliveryLeadEvents, DeliveryLeadState } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import type { RoleWakeResult } from "./domain/sessions";
import type { DeliveryLeadStamp } from "./store/delivery-lead";
import { acceptedStandard, standardReadsScore, standardWeighs } from "./delivery-lead";
import { expiryLine, UPKEEP_EXPIRY_CLOSER, UPKEEP_EXPIRY_MS } from "./upkeep-weigh";
import { FILING_FLOOR_CLOSER, HELD_FINDING_CLOSERS, scoredFloorLine } from "./filing-floor";
import type { ClockSpec } from "./clock";
import { startable } from "./needs";
import { inLine, UPKEEP } from "./order";
import { readOrders } from "./order-read";
import { DELIVERY_LEAD_ASKED_FOR_TASK, DELIVERY_LEAD_DAILY_TASK, DELIVERY_LEAD_DRAFT_TASK, DELIVERY_LEAD_LIKELIHOOD_TASK, deliveryLeadEventTask, type PlatformText } from "./wakes";
import { log as serverLog } from "./log";
import { withStamp, type ToldStamp } from "./told-stamp";

/**
 * When the Delivery lead is woken (AFK-1189, Decided 15 of AFK-1179's plan,
 * paced as settled with AFK-1123). Every five minutes, for each product with
 * the role on, the sweep reads from the store what happened since the role
 * last looked — todos filed, incidents marked, landings, Roadmap rows
 * placed or iced, and epics delivered (their last open member on the
 * product closed, AFK-1316) — so a restart loses no event:
 *
 * - with no Balance standard yet, it wakes the role to draft one, at most
 *   once a day, and never while a first draft of it is on an open trust
 *   todo (AFK-3547), which the role redraws from the answer it is told;
 * - once one is accepted, its daily run comes every 24 hours, the first at
 *   once;
 * - an incident marked wakes it at the next tick;
 * - the other events wake it at most once an hour, carrying everything since
 *   its last wake, and an hour with none wakes nothing;
 * - but upkeep filed since it last looked, that the sweep could start, wakes
 *   it at the next tick while upkeep's order holds nothing the sweep could
 *   start (AFK-1422): a dry order otherwise leaves upkeep's share unused
 *   until the hour is up. A todo it has seen and left out wakes nothing.
 *
 * An hour or a day is due a minute short (`DELIVERY_LEAD_SLACK_MS`), so a
 * tick a hair early on the last wake's stamp is not put off a whole tick.
 *
 * A wake refused because the role is already live stamps nothing, so the
 * next tick tries again, and `wakeRole` says so in the log at most hourly;
 * a live session resting only on its stored card is replaced rather than
 * refusing it (AFK-7160). So does one whose session never comes up: its
 * stamp is put back (AFK-2569), or those events would never reach the role.
 * The wake's `delivery_lead_wake` event carries the stamp (`told-stamp.ts`,
 * AFK-5661), so a restart that takes the session before its first turn puts
 * it back too.
 */
export const DELIVERY_LEAD_SWEEP_MS = 5 * 60 * 1000;
export const DELIVERY_LEAD_DAY_MS = 24 * 3_600_000;
export const DELIVERY_LEAD_EVENT_MS = 3_600_000;
/** How far short of its hour or day a tick still counts as due: a tick's own drift, well inside one sweep. */
export const DELIVERY_LEAD_SLACK_MS = 60_000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface DeliveryLeadWorld {
  wake: (productId: string, label: string, task: PlatformText, event: { type: "delivery_lead_wake"; payload: unknown }) => Promise<RoleWakeResult>;
  /** Run `undo` should the session a wake started never come up (`SessionManager.ifWokenStartFails`). */
  ifStartFails: (sessionId: string, undo: () => Promise<void>) => void;
  /** Tell the role words it must hear, saved until it does (`tellRole`). */
  tell: (productId: string, key: "likelihood_amendment" | "asked_for_amendment", task: PlatformText, label: string) => Promise<void>;
}

const managerWorld: DeliveryLeadWorld = {
  wake: async (productId, label, task, event) => {
    const { roleWakes } = await import("./role-wakes");
    return await roleWakes.wakeRole({ altitude: "product", id: productId }, "delivery_lead", { label, task, attended: false, scheduled: true, event });
  },
  ifStartFails: (sessionId, undo) => {
    void import("./role-wakes").then(({ roleWakes }) => roleWakes.ifWokenStartFails(sessionId, undo)).catch((e) => serverLog.warn("delivery-lead-sweep", `${sessionId}'s failed start won't put its stamp back`, e));
  },
  tell: async (productId, key, task, label) => {
    const { tellRole } = await import("./role-words");
    await tellRole({ productId, job: "delivery_lead" }, key, { message: task, event: { type: key, payload: {} } }, { wakeLabel: label });
  },
};

/**
 * Wake the role with the stamp on its event, and stamp a wake that went out,
 * putting the stamp back should its session never come up. Whether it woke.
 */
async function wakeAndStamp(
  product: Product,
  label: string,
  task: PlatformText,
  stamp: DeliveryLeadStamp,
  at: string,
  state: DeliveryLeadState | null,
  world: DeliveryLeadWorld,
): Promise<boolean> {
  const before = state && { seenAt: state.seenAt, lastDailyAt: state.lastDailyAt, lastEventWakeAt: state.lastEventWakeAt, draftedAt: state.draftedAt };
  const told: ToldStamp = { kind: "delivery-lead", stamp, at, before };
  const woke = await world.wake(product.id, label, task, withStamp("delivery_lead_wake", { label }, told));
  if (!woke.ok) return false;
  await stampDeliveryLead(product.id, stamp, at);
  if (woke.sessionId) world.ifStartFails(woke.sessionId, async () => void (await unstampDeliveryLead(product.id, stamp, at, before)));
  return true;
}

/** What one product's tick did, for the log and the suite. */
export type DeliveryLeadTick = "drafting" | "daily" | "events" | null;

/** One product's tick: which wake is due, and the stamp it writes once the wake starts. */
export async function tickProduct(product: Product, now: Date, world: DeliveryLeadWorld = managerWorld): Promise<DeliveryLeadTick> {
  if (!product.rolesOn.includes("delivery_lead")) return null;
  const at = now.toISOString();
  const state = await getDeliveryLeadState(product.id);
  const standard = await acceptedStandard(product.id);
  const since = (t: string | null | undefined) => (t ? now.getTime() - Date.parse(t) : Infinity);
  const past = (t: string | null | undefined, ms: number) => since(t) >= ms - DELIVERY_LEAD_SLACK_MS;
  if (!standard) {
    if (!past(state?.draftedAt, DELIVERY_LEAD_DAY_MS)) return null;
    // Its first draft waits on an open trust todo, answered or not (AFK-3547): a person moves it next.
    if (await openFirstDraft(product.id, "delivery_lead")) return null;
    if (!(await wakeAndStamp(product, "Balance standard", DELIVERY_LEAD_DRAFT_TASK, { drafted: true }, at, state, world))) return null;
    return "drafting";
  }
  // Once per product, asked to file the likelihood amendment (AFK-2930):
  // stamped before it is said, so a declined amendment is never asked again.
  // The words are saved until the role hears them, so a wake refused now is
  // said later; and a wake below refused because the tell woke the role is
  // tried again next tick, so the tell holds up nothing.
  if (!state?.likelihoodToldAt && !(await standardWeighs(product.id)) && (await claimLikelihoodTell(product.id, at))) {
    await world.tell(product.id, "likelihood_amendment", DELIVERY_LEAD_LIKELIHOOD_TASK, "Likelihood amendment");
  }
  // Once per product, asked to put work a person asked for above debt
  // (AFK-3596), stamped before it is said as the likelihood tell is. The lead
  // judges whether its standard already says so.
  if (!state?.askedForToldAt && (await claimAskedForTell(product.id, at))) {
    await world.tell(product.id, "asked_for_amendment", DELIVERY_LEAD_ASKED_FOR_TASK, "Asked-for amendment");
  }
  const seen = state?.seenAt ?? standard.acceptedAt;
  if (past(state?.lastDailyAt, DELIVERY_LEAD_DAY_MS)) {
    if (!(await wakeAndStamp(product, "Daily run", DELIVERY_LEAD_DAILY_TASK, { daily: true, seenAt: at }, at, state, world))) return null;
    return "daily";
  }
  const events = await deliveryLeadEvents(product.id, seen);
  const others = events.filed + events.landings + events.placed + events.delivered + events.iced;
  const hourly = events.incidents > 0 || (others > 0 && past(state?.lastEventWakeAt, DELIVERY_LEAD_EVENT_MS));
  const dry = !hourly && events.filed > 0 && (await upkeepRanDry(product.id, seen));
  if (!hourly && !dry) return null;
  const label = events.incidents > 0 ? "Incident" : dry ? "Upkeep ran dry" : "Events";
  if (!(await wakeAndStamp(product, label, deliveryLeadEventTask(events, dry), { event: true, seenAt: at }, at, state, world))) return null;
  return "events";
}

/**
 * Whether upkeep's order holds nothing the sweep could start while upkeep
 * filed after `seen` could (AFK-1422): the sweep's own reading, `inLine`
 * and `startable` over the order's needs, as `candidates` asks it.
 */
export async function upkeepRanDry(productId: string, seen: string): Promise<boolean> {
  const orders = await readOrders();
  const order = orders.byProduct.get(productId);
  if (!order) return false;
  // A todo a placed row pulls starts on that row's turn (AFK-2245), so it is no upkeep work to wake for.
  const canStart = (t: (typeof order.upkeep.ordered)[number]) => !order.pulled.has(t.id) && inLine(t) && startable(t, orders.needs.get(t.id) ?? []);
  if (order.upkeep.ordered.some(canStart)) return false;
  const after = Date.parse(seen);
  return order.upkeep.unordered.some((t) => Date.parse(t.createdAt) > after && canStart(t));
}

/** One tick over every active product. */
export async function sweepDeliveryLead(
  now: Date = new Date(),
  world: DeliveryLeadWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  for (const product of await listProducts("active")) {
    try {
      const did = await tickProduct(product, now, world);
      if (did) log(`delivery lead: woke on ${product.name} (${did})`);
    } catch (e) {
      serverLog.error("delivery-lead-sweep", `the Delivery lead sweep failed on ${product.slug}`, e);
    }
  }
  try {
    const expired = await expireUpkeep(now);
    if (expired.length > 0) log(`upkeep expiry: closed ${expired.join(", ")} below upkeep's floor`);
  } catch (e) {
    serverLog.error("delivery-lead-sweep", "upkeep's expiry failed", e);
  }
  try {
    const held = await holdScoredUpkeep(now);
    if (held.length > 0) log(`upkeep's floor: held ${held.length} the Delivery lead scored tier 6 or 7: ${held.join(", ")}`);
  } catch (e) {
    serverLog.error("delivery-lead-sweep", "upkeep's floor on the Delivery lead's score failed", e);
  }
}

/**
 * Upkeep's floor on the Delivery lead's score (AFK-7258): close as won't do,
 * held below the floor until it is seen again, each open upkeep todo the
 * lead last scored tier 6 or 7, as the filing floor holds a finder's. Only
 * on a product whose Delivery lead is on and whose accepted standard's floor
 * reads every likelihood (`standardReadsScore`), found before anything else
 * is read, so a tick where no standard reads the score costs only those
 * reads. The store's condition
 * (`SCORE_HOLDABLE`) spares a todo moved since its score, one an open todo
 * needs, and one reopened out of a floor; the order, read fresh once
 * something is due, spares one an item holds without an epic. `order_upkeep`
 * holds what it scores at once, so a tick finds the rest: the first after
 * a standard gains the wording is the one-off pass over upkeep as it stood,
 * and later ones a todo whose need closed. Returns the refs it held; with
 * `productId`, on that product alone.
 */
export async function holdScoredUpkeep(now: Date, productId: string | null = null): Promise<string[]> {
  // Gate before the board is read: while no standard reads the score, a tick reads nothing more.
  const products = productId ? [await getProduct(productId)].filter((p): p is Product => !!p && p.status === "active") : await listProducts("active");
  const reading: string[] = [];
  for (const p of products) if (p.rolesOn.includes("delivery_lead") && (await standardReadsScore(p.id))) reading.push(p.id);
  if (reading.length === 0) return [];
  const due = await dueScoredHolds(HELD_FINDING_CLOSERS, reading);
  if (due.length === 0) return [];
  const orders = await readOrders();
  const held: string[] = [];
  for (const t of due) {
    if (orders.byProduct.get(t.productId)?.rowOf.get(t.todoId) !== UPKEEP) continue;
    const line = scoredFloorLine(t.tier, t.likelihood, now);
    if (await holdScoredTodo(BY_PLATFORM, t.todoId, line, FILING_FLOOR_CLOSER, HELD_FINDING_CLOSERS)) held.push(t.ref);
  }
  return held;
}

/**
 * Upkeep's expiry (AFK-2930, D5 of AFK-2908's plan): close as won't do each
 * todo below the floor for 21 days, on the scores the Delivery lead
 * recorded. The platform's act, not the lead's: `closed_by` is the sweep's,
 * the reason is the closing line, and its filer is not woken; the lead's
 * read_upkeep lists it and any person can reopen it. Only on a product
 * whose Delivery lead is on and whose accepted standard still names the
 * floor. The store's condition spares a todo edited since its score, one
 * an open todo needs, and one plainly no longer upkeep; the order, read
 * fresh once something is due, spares one an item holds without an epic,
 * such as a journey its criteria name (AFK-3790).
 */
export async function expireUpkeep(now: Date): Promise<string[]> {
  const before = new Date(now.getTime() - UPKEEP_EXPIRY_MS).toISOString();
  const weighs = new Map<string, boolean>();
  const closed: string[] = [];
  const due = await dueUpkeepExpiries(before);
  const orders = due.length > 0 ? await readOrders() : null;
  for (const t of due) {
    if (!weighs.has(t.productId)) {
      const product = await getProduct(t.productId);
      weighs.set(t.productId, !!product && product.status === "active" && product.rolesOn.includes("delivery_lead") && (await standardWeighs(product.id)));
    }
    if (!weighs.get(t.productId)) continue;
    if (orders?.byProduct.get(t.productId)?.rowOf.get(t.todoId) !== UPKEEP) continue;
    const line = expiryLine(t.belowFloorSince, t.tier, t.likelihood);
    if (await expireUpkeepTodo(BY_PLATFORM, t.todoId, before, line, UPKEEP_EXPIRY_CLOSER)) closed.push(t.ref);
  }
  return closed;
}

/** The sweep's clock, started from `instrumentation.ts`. */
export const deliveryLeadClock: ClockSpec = {
  name: "Delivery lead sweep",
  everyMs: DELIVERY_LEAD_SWEEP_MS,
  tick: (now) => sweepDeliveryLead(now, managerWorld, (msg) => serverLog.info("delivery-lead-sweep", msg)),
};
