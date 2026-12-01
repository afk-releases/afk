import type { Delivery, DeliveryQuery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { OpsSchedule } from "../ops-schedule-types";
import { AFK_ROLLBACK_JOB, afkRollbackRefusal, ranJustBefore, rollbackCardReasons, type DeliveryAsker } from "./gate";
import type { NewestDelivered } from "./chain";
import type { TargetsBreach } from "./targets-gate";
import { log } from "../log";
import { fitOnPlan } from "../title-cut";

/**
 * afk rolling a production place back by itself (AFK-5511, part 6 of
 * AFK-5244's plan). Where the watch after a target's newest delivery sees a
 * breach of a stored probe or route reading (`targetsBreachesRead`), and the
 * accepted Ops policy names the target on a `rollback:` line, afk delivers
 * it the version it ran just before, by its own delivery record, as a
 * delivery like any other: recorded under job `afk`, with its why in `what`,
 * and judged by `gate.ts` as every delivery is.
 *
 * - **Refused**, on the record, where the gate would refuse it
 *   (`afkRollbackRefusal`): the target ran nothing before, the newest
 *   delivery is afk's own rollback, or it ran a destructive migration; or,
 *   once evaluated, the release is too old for a hub's store (AFK-2607).
 * - **Held for a person** where its change set destroys something, carries
 *   one of the Security standard's *Delivery* dangers, or its `deliver:` line
 *   reserves it (`ask`, or `ask-destructive` with something destructive):
 *   the evaluation stays, waiting on the ops manager's confirming call,
 *   whose card puts the change set to the user, and an incident is filed.
 * - **Otherwise it goes**: confirmed now, and running past this call.
 *
 * Each breached delivery is acted on once: an afk delivery to the target
 * since it finished is the record that it was. The ops manager is woken
 * after, by the ops wake sweep, with what was done (`ROLLBACK_WAKE_TASK`).
 */

/** What afk did about one breached delivery. */
export interface RollbackAct {
  /** The breached delivery. */
  breach: string;
  target: string;
  /** `going`: confirmed and running or delivered; `held`: waits on the ops manager's call and the user's card; `refused`: recorded, and nothing ran; `failed`: its evaluation or delivery failed. */
  state: "going" | "held" | "refused" | "failed";
  /** afk's own delivery, which says how. */
  deliveryId: string | null;
  why: string;
}

export interface RollbackWorld {
  getDelivery: (id: string) => Promise<Delivery | null>;
  /** Newest first, narrowed as the store narrows them (AFK-8983). */
  listDeliveries: (productId: string, q: DeliveryQuery & { target: string; limit: number | null }) => Promise<Delivery[]>;
  getDeliveryTarget: (productId: string, name: string) => Promise<DeliveryTarget | null>;
  evaluate: (product: Product, target: string, version: string, who: DeliveryAsker) => Promise<Delivery>;
  /** The confirming call, which runs past this one: only how it stood when it came back. */
  confirm: (product: Product, deliveryId: string, carried: { changeSet: string; what: string }, who: DeliveryAsker) => Promise<{ state: string; delivery: Delivery; note?: string }>;
  /** A refusal on the record: a delivery of `version` that nothing evaluated, refused with `why`. */
  recordRefusal: (product: Product, target: string, version: string, what: string, why: string) => Promise<Delivery>;
  /** Refuse an evaluation on the record, with `why`, so nothing confirms it. */
  refuseEvaluation: (deliveryId: string, what: string, why: string) => Promise<void>;
  /** Say on a held evaluation why it waits. */
  holdEvaluation: (deliveryId: string, what: string, judgement: string) => Promise<void>;
  /** File an incident: a todo filed by afk's rollback, marked live and broken now. */
  fileIncident: (product: Product, title: string, body: string, line: string) => Promise<{ ref: string }>;
  /** The prefix the product's refs mint with, which Plan's row leads a title with. */
  todoPrefix: (productId: string) => Promise<string>;
}

export const AFK_ROLLBACK: DeliveryAsker = { sessionId: null, job: AFK_ROLLBACK_JOB };

const short = (sha: string) => sha.slice(0, 7);

/** afk's own newest delivery to a target since a breached delivery finished: the record that it was acted on, asked for alone (AFK-8983). */
async function actedOn(world: RollbackWorld, productId: string, target: string, breached: Delivery): Promise<Delivery | null> {
  const since = breached.finishedAt ?? breached.createdAt;
  return (await world.listDeliveries(productId, { target, job: AFK_ROLLBACK_JOB, since, limit: 2 })).find((d) => d.id !== breached.id) ?? null;
}

/** An earlier act, as the record of afk's delivery reads it. */
function asRecorded(b: TargetsBreach, d: Delivery): RollbackAct {
  const state: RollbackAct["state"] =
    d.state === "evaluated" ? "held" : d.state === "refused" || d.state === "superseded" || d.state === "declined" ? "refused" : d.state === "failed" || d.state === "interrupted" ? "failed" : "going";
  return { breach: b.id, target: b.target, state, deliveryId: d.id, why: d.judgement ?? d.what ?? "" };
}

/**
 * Act on each breach a `rollback:` line licenses, once: returns what was
 * done about each, made now or before; a breach afk may not act on is left
 * out, and its wake is the breach wake as before.
 */
export async function rollBackBreaches(product: Product, schedule: OpsSchedule, breaches: TargetsBreach[], world: RollbackWorld): Promise<RollbackAct[]> {
  const acts: RollbackAct[] = [];
  for (const b of breaches) {
    if (!schedule.rollbacks.includes(b.target)) continue;
    try {
      const act = await rollBackOne(product, schedule, b, world);
      if (act) acts.push(act);
    } catch (e) {
      log.error("rollback", `afk's rollback of ${product.slug}/${b.target} after delivery ${b.id}`, e);
    }
  }
  return acts;
}

async function rollBackOne(product: Product, schedule: OpsSchedule, b: TargetsBreach, world: RollbackWorld): Promise<RollbackAct | null> {
  const breached = await world.getDelivery(b.id);
  if (!breached) return null;
  // afk never rolls back its own rollback: the breach wake puts that to the ops manager.
  if (breached.job === AFK_ROLLBACK_JOB) return null;
  const earlier = await actedOn(world, product.id, b.target, breached);
  if (earlier) return asRecorded(b, earlier);

  // Read as the gate reads it at the turn.
  const newest: NewestDelivered = async (q = {}) => (await world.listDeliveries(product.id, { target: b.target, state: "delivered", ...q, limit: 1 }))[0] ?? null;
  const before = await ranJustBefore(newest, breached);
  const breach = `${b.target} crossed its targets in the watch after ${short(breached.version)}: ${b.label.replace(/^targets: /, "").replace(/; roll back first$/, "")}`;
  const what = `afk's rollback: ${breach}${before ? `, so it goes back to ${short(before)}` : ""}`;
  const incident = async (state: string, why: string, deliveryId: string | null) => {
    const body = [
      `${breach}.`,
      ...b.detail.map((l) => `- ${l}`),
      "",
      `afk's rollback under the Ops policy's \`rollback: ${b.target}\` ${state}: ${why}.`,
      deliveryId ? `Its delivery is ${deliveryId} (list_deliveries for ${b.target}).` : "",
      "The ops manager is woken to act: confirm the rollback where it waits on the user's card, or roll back by hand, then file the fix.",
    ]
      .filter((l) => l !== "")
      .join("\n");
    // The title is the work, cut by Plan's row; the line says what is broken and where (AFK-11295).
    const title = fitOnPlan("Find why ", b.target, ` crossed its targets after ${short(breached.version)}`, await world.todoPrefix(product.id));
    return world.fileIncident(product, title, body, `${b.target} crossed the Quality register's targets after ${short(breached.version)}; afk's rollback ${state}`);
  };

  const refusal = afkRollbackRefusal(b.target, before ?? breached.version, { over: breached, before });
  if (refusal) {
    const d = await world.recordRefusal(product, b.target, before ?? breached.version, what, refusal);
    await incident("was refused", refusal, d.id);
    return { breach: b.id, target: b.target, state: "refused", deliveryId: d.id, why: refusal };
  }

  let evaluated: Delivery;
  // What was on the record before, so only the evaluation's own record is read as it.
  const known = new Set((await world.listDeliveries(product.id, { target: b.target, job: AFK_ROLLBACK_JOB, version: before ?? undefined, state: ["failed", "refused"], limit: null })).map((d) => d.id));
  try {
    evaluated = await world.evaluate(product, b.target, before!, AFK_ROLLBACK);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // A failed evaluation is recorded already, and so is a fence's that Helm won't render, refused with the way back
    // (AFK-7419); a refusal before either is recorded here, so the breach is acted on once.
    const recorded = (await world.listDeliveries(product.id, { target: b.target, job: AFK_ROLLBACK_JOB, version: before ?? undefined, state: ["failed", "refused"], limit: known.size + 1 })).find(
      (d) => d.version === before && !known.has(d.id),
    );
    const d = recorded ?? (await world.recordRefusal(product, b.target, before!, what, why));
    const failed = recorded?.state === "failed";
    await incident(failed ? "failed" : "was refused", why, d.id);
    return { breach: b.id, target: b.target, state: failed ? "failed" : "refused", deliveryId: d.id, why };
  }

  // Judged again with the evaluation's own reads (AFK-2607): a release too old for the store's steps is refused, as its turn would refuse it.
  const tooOld = afkRollbackRefusal(b.target, before!, { over: breached, before }, evaluated.evidence);
  if (tooOld) {
    await world.refuseEvaluation(evaluated.id, what, tooOld);
    await incident("was refused", tooOld, evaluated.id);
    return { breach: b.id, target: b.target, state: "refused", deliveryId: evaluated.id, why: tooOld };
  }

  // A person's, whoever confirms it: the deliver line's own reservation, and what the change set destroys or moves.
  const rule = schedule.deliveries.find((r) => r.target === b.target);
  const reasons = [
    ...(rule?.ask ? [`\`deliver: ${rule.text}\` reserves every delivery to ${b.target} to the user`] : []),
    // What it destroys covers `ask-destructive` too.
    ...rollbackCardReasons(evaluated.changes),
  ];
  if (reasons.length) {
    const why = `it needs the user's card: ${reasons.join("; ")}`;
    await world.holdEvaluation(evaluated.id, what, `afk's rollback waits on the ops manager's confirming call, whose card puts its change set to the user: ${reasons.join("; ")}`);
    await incident("needs the user's card", reasons.join("; "), evaluated.id);
    return { breach: b.id, target: b.target, state: "held", deliveryId: evaluated.id, why };
  }

  const o = await world.confirm(product, evaluated.id, { changeSet: evaluated.changeText, what }, AFK_ROLLBACK);
  // Held by a card on a mate in its cluster (AFK-2419): nothing ran, so it is an incident as a refusal is.
  // Interrupted with nothing run (AFK-8886): an incident, recorded as failed, as an earlier act reads it (`asRecorded`).
  if (o.state === "refused" || o.state === "failed" || o.state === "held" || o.state === "interrupted") {
    const why = (o.state === "held" ? o.note : null) ?? (o.state === "interrupted" ? null : o.delivery.judgement) ?? o.delivery.output?.split("\n").at(-1) ?? o.state;
    await incident(o.state === "failed" ? "failed" : o.state === "held" ? "was held" : o.state === "interrupted" ? "was interrupted" : "was refused", why, o.delivery.id);
    return { breach: b.id, target: b.target, state: o.state === "interrupted" ? "failed" : o.state, deliveryId: o.delivery.id, why };
  }
  return { breach: b.id, target: b.target, state: "going", deliveryId: o.delivery.id, why: what };
}

/** The world afk's own rollback runs in: the store's deliveries, `deliver.ts`'s evaluate and confirm, and an incident filed by afk's rollback. */
export async function platformRollbackWorld(): Promise<RollbackWorld> {
  const [deliveries, deliver, writes, products] = await Promise.all([
    import("../store/bound/deliveries"),
    import("./deliver"),
    import("../store/bound/todo-writes"),
    import("../store/bound/products"),
  ]);
  return {
    getDelivery: deliveries.getDelivery,
    listDeliveries: deliveries.listDeliveries,
    getDeliveryTarget: deliveries.getDeliveryTarget,
    evaluate: (product, target, version, who) => deliver.evaluateDelivery(product, target, version, who),
    // Its delivery runs on past the sweep's tick; the record says how it ends.
    confirm: (product, id, carried, who) => deliver.confirmDelivery(product, id, carried, who, undefined, { waitMs: 2_000 }),
    recordRefusal: async (product, target, version, what, why) => {
      const d = await deliveries.recordEvaluation({ productId: product.id, target, version, changes: [], changeText: "(not evaluated: afk's rollback was refused first)", pins: {}, sessionId: null, job: AFK_ROLLBACK_JOB });
      return (await deliveries.updateDelivery(d.id, { state: "refused", what, judgement: why, finishedAt: new Date().toISOString() }))!;
    },
    refuseEvaluation: async (id, what, why) => {
      await deliveries.updateDelivery(id, { state: "refused", what, judgement: why, finishedAt: new Date().toISOString() }, { from: "evaluated" });
    },
    holdEvaluation: async (id, what, judgement) => {
      await deliveries.updateDelivery(id, { what, judgement });
    },
    fileIncident: async (product, title, body, line) => {
      const { todo } = await writes.createTodoWith([product.id, title, { creator: "agent", part: "rollback" }, body], (t) => products.setTodoIncident({ kind: "platform" }, t.id, line));
      return { ref: todo.ref };
    },
    todoPrefix: async (productId) => (await products.todoPrefixFor(productId)).prefix,
  };
}
