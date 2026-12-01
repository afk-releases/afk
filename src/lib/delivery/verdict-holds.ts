import { createHash } from "node:crypto";
import type { InboxItem } from "../domain/activity";
import type { Delivery } from "../domain/declared-tools";
import { VERDICT_RETELL_MS, type DeliveryVerdictHold } from "../domain/delivery-chains";
import { ROLE_LABEL } from "../domain/jobs";
import type { Product } from "../domain/products";
import type { Todo } from "../domain/todos";
import { AFK_PROMOTION_JOB, PROMOTE_CLOCK } from "../afk-jobs";
import { log } from "../log";
import { platformText } from "../platform-text";
import { withStamp } from "../told-stamp";
import { JUDGE_WORD, type DeliveryAsker, type VerdictAsk, type VerdictJudge, type VerdictStanding } from "./gate";

/**
 * A role's verdict on a delivery's change set, in place of the user's card
 * (AFK-9443, part 6 of AFK-9415's plan). The gate (`personsReasons`) says
 * which changes need one and whose: on an `ask-data` line a Delivery danger
 * staging didn't prove goes to the Security lead, and a destroy or a data
 * store's restart afk asks about to the ops manager, so no role judges its
 * own act; on an `ask-security` line every change goes to the Security
 * lead. A delete of something that holds data stays the user's.
 *
 * A verdict works as a held guarded file's does (`guardrails/hold.ts`,
 * AFK-1004): `approve` lets the delivery's asker confirm it, `decline`
 * refuses it naming the rule it rests on, and `widen` files an amendment to
 * the judge's own document, the Security standard or the Ops policy, which
 * the user answers in the Inbox; on Accept the role judges it again. It
 * binds to the digest of the version and the change set (AFK-10963), so a
 * fresh evaluation of an identical change set at the same version meets the
 * same verdict, and any other change set, or the same words at another
 * version, is asked afresh. Where none comes within two hours, people are alerted, never
 * shown the change set.
 */

async function db() {
  return {
    ...(await import("../store/bound/delivery-verdicts")),
    ...(await import("../store/bound/amendments")),
    ...(await import("../store/bound/audit")),
    ...(await import("../store/bound/docs")),
    ...(await import("../store/bound/products")),
    ...(await import("../store/bound/deliveries")),
  };
}

/** How long a change set waits for a verdict before people are alerted, never shown it: as long as a held guarded file waits (`VERDICT_ALERT_MS` in hold.ts). */
export const DELIVERY_VERDICT_ALERT_MS = 2 * 60 * 60 * 1000;

/**
 * The digest a verdict binds to: the target, the version it delivers and its
 * change set's text, exactly. The version is in it because a change line can
 * name what changes without its values (a Terraform attribute, AFK-10963), so
 * two different changes may read word for word alike; at one version the
 * plan they come from is the same.
 */
export function verdictDigest(target: string, version: string, changeText: string): string {
  return createHash("sha256").update(`${target}\n${version}\n${changeText}`).digest("hex");
}

/** The document each judge rules under, and widens. */
const DOCUMENT: Record<VerdictJudge, string> = { security_lead: "Security standard", ops_manager: "Ops policy" };

const short = (sha: string) => sha.slice(0, 7);

/** The verdict wake's title, row W8 of AFK-9415's plan. */
export const verdictWakeTitle = (v: Pick<DeliveryVerdictHold, "target" | "version">) => `Verdict on ${v.target} at ${short(v.version)}`;

/**
 * Where each verdict a change set needs stands, read for the gate's turn:
 * the judge's verdict on exactly this change set at this version, `waiting` where none was
 * given or a widen waits on its amendment.
 */
export async function verdictStandings(productId: string, d: Pick<Delivery, "target" | "version" | "changeText">, asks: VerdictAsk[]): Promise<VerdictStanding[]> {
  const found = await (await db()).deliveryVerdictsFor(productId, d.target, verdictDigest(d.target, d.version, d.changeText));
  return asks.map((a) => {
    const v = found.find((f) => f.judge === a.judge);
    const state = v?.outcome === "approved" ? "approved" : v?.outcome === "declined" ? "declined" : "waiting";
    return { judge: a.judge, state, rule: v?.rule ?? null, why: v?.why ?? null };
  });
}

/**
 * Whether each verdict a change set needs is still asked on exactly it: an
 * open row of that judge's on this target, version and text. An evaluation
 * held for a verdict on a digest that no longer stands, as one asked under
 * an older digest does, reads false, so its asker asks again (AFK-10963).
 */
export async function verdictsOpen(productId: string, d: Pick<Delivery, "target" | "version" | "changeText">, asks: VerdictAsk[]): Promise<boolean> {
  const digest = verdictDigest(d.target, d.version, d.changeText);
  const open = (await (await db()).openDeliveryVerdicts(productId)).filter((v) => v.target === d.target && v.digest === digest);
  return asks.every((a) => open.some((v) => v.judge === a.judge));
}

/**
 * Ask for each verdict a change set needs, where none stands on exactly it:
 * the judge is told, or woken. What the asker hears: who it waits on, and
 * that it confirms again once each approves.
 */
export async function askVerdicts(product: Pick<Product, "id" | "name">, d: Pick<Delivery, "id" | "target" | "version" | "changeText">, asks: VerdictAsk[], who: DeliveryAsker): Promise<string> {
  const store = await db();
  const digest = verdictDigest(d.target, d.version, d.changeText);
  for (const a of asks) {
    const { verdict, fresh, superseded } = await store.askDeliveryVerdict({
      productId: product.id,
      target: d.target,
      version: d.version,
      deliveryId: d.id,
      judge: a.judge,
      digest,
      lines: a.lines,
      askerJob: who.job,
      askerSessionId: who.sessionId,
    });
    if (fresh || (!verdict.judgeAskedAt && !verdict.verdict)) await askJudge(verdict).catch((e) => log.warn("verdicts", `${JUDGE_WORD[a.judge]} wasn't asked about ${d.target}: ${(e as Error).message}`));
    // A verdict the target moved past ends its asker's wait: told, unless this asker is the one evaluating again.
    for (const old of superseded) {
      if (old.askerJob === who.job && old.askerSessionId === who.sessionId) await store.markVerdictTold(old.id);
      else await tellAsker(old).catch((e) => log.warn("verdicts", `the asker of delivery ${old.deliveryId} wasn't told it was superseded: ${(e as Error).message}`));
    }
  }
  const whose = asks.map((a) => `${JUDGE_WORD[a.judge]}'s verdict`).join(" and ");
  const again =
    who.job === AFK_PROMOTION_JOB
      ? "afk confirms it again once each approves"
      : "you are told once each is given, or once a later evaluation of the target leaves this change set unjudged: on an approve, confirm it again with the same change set";
  return `Nothing ran, and delivery ${d.id} stays evaluated: its change set waits on ${whose}, under the accepted Ops policy's line for ${d.target}. ${again}; a decline refuses it, naming the rule.`;
}

/** Whether a judge's role is on, and its document has accepted text: nothing is judged before. */
async function judgeReady(v: Pick<DeliveryVerdictHold, "productId" | "judge">): Promise<{ id: string; acceptedAt: string } | null> {
  const store = await db();
  const product = await store.getProduct(v.productId);
  if (!product?.rolesOn.includes(v.judge)) return null;
  const doc = await store.signedDocFor(v.productId, v.judge);
  return doc?.acceptedAt ? { id: doc.id, acceptedAt: doc.acceptedAt } : null;
}

export const VERDICT_RULES = (judge: VerdictJudge) =>
  `Judge it against this product's ${DOCUMENT[judge]}, by what the change set lets someone do, and call judge_delivery with one verdict, final once given, naming the section it rests on as \`rule\`: \`approve\` where the ${DOCUMENT[judge]} accepts it, and its asker delivers it; \`decline\` where it can't, and the delivery is refused; \`widen\` where the change is wanted and the ${DOCUMENT[judge]} doesn't accept it yet. To widen, first file one amendment to the ${DOCUMENT[judge]} with file_trust, worded as the rule every change of its kind will meet from then on, never as a yes to this one, its body naming this delivery; then call judge_delivery with \`widen\` and the trust todo's ref as \`trust\`. The delivery waits on the user's answer: on Accept it is put to you again; on Decline it is declined. read_delivery_verdicts gives the change set whole.`;

export function judgeTask(v: DeliveryVerdictHold): string {
  const again = v.widenedAt ? ` The user has accepted the amendment it waited on, so judge it again under the ${DOCUMENT[v.judge]} as it now reads.` : "";
  const asker = v.askerJob === AFK_PROMOTION_JOB ? "afk's own promotion" : v.askerJob ? `a ${v.askerJob} session` : "a delivery";
  return [
    `${asker} would deliver ${v.target} at ${short(v.version)}, and its change set waits on your verdict (verdict ${v.id}).${again}`,
    `What staging didn't prove, which you judge:\n${v.lines.map((l) => `- ${l}`).join("\n")}`,
    VERDICT_RULES(v.judge),
  ].join("\n\n");
}

/**
 * Tell or wake the judge with a verdict to give; stamped once the words
 * went somewhere, else the sweep asks again. The event carries the stamp's
 * time, so the lost-tells sweep puts the ask back where its session came
 * up and never heard it (AFK-9711, as AFK-5993's guardrail asks).
 */
async function askJudge(v: DeliveryVerdictHold): Promise<boolean> {
  if (!(await judgeReady(v))) return false;
  const store = await db();
  const { roleWakes } = await import("../role-wakes");
  const label = verdictWakeTitle(v);
  const at = new Date().toISOString();
  const event = withStamp("delivery_verdict_task", { verdict: v.id, label }, { kind: "delivery-verdict", verdict: v.id, leg: "asked", at });
  let stamped = false;
  await roleWakes.tell(
    { roleOf: { productId: v.productId, job: v.judge } },
    async (live) => {
      // The judge never judges its own asking (AFK-9443): a session that asked is passed over for a fresh one.
      if (live && v.askerSessionId && live.id === v.askerSessionId) return null;
      // Read again as it goes out: one settled or superseded since has nothing left to judge.
      if ((await store.getDeliveryVerdict(v.id))?.outcome) return null;
      return { message: platformText(judgeTask(v)), event, label };
    },
    {
      key: `delivery_verdict_task:${v.id}`,
      ifAway: "wake",
      wake: { label, attended: false },
      settled: async (r) => {
        if ("told" in r || "woke" in r) stamped = await store.markVerdictAsked(v.id, at);
        else if ("refused" in r && r.refused === "start-failed") await store.unmarkVerdictAsked(v.id);
      },
    },
  );
  return stamped;
}

/** A verdict as judge_delivery takes it. */
export interface DeliveryVerdictInput {
  verdict: "approve" | "decline" | "widen";
  rule: string;
  why: string;
  trust?: string;
}

/**
 * A role's verdict on an open verdict, final once given. Refused from
 * another role than the one asked, from the session that asked for the
 * delivery, and before the judge's document has accepted text. A widen
 * names a trust todo carrying a pending amendment to that document.
 */
export async function giveDeliveryVerdict(productId: string, job: string, sessionId: string, id: string, input: DeliveryVerdictInput): Promise<DeliveryVerdictHold> {
  const store = await db();
  const v = await store.getDeliveryVerdict(id);
  if (!v || v.productId !== productId) throw new Error(`no delivery verdict ${id} on this product`);
  if (v.judge !== job) throw new Error(`that verdict is ${JUDGE_WORD[v.judge]}'s to give, not yours`);
  if (v.outcome === "superseded") throw new Error(`that change set was superseded before a verdict${v.note ? ` (${v.note})` : ""}: read_delivery_verdicts lists what is open`);
  if (v.outcome) throw new Error(`that verdict was already ${v.outcome}`);
  if (v.verdict === "widen") throw new Error(`that change set waits on the amendment your widen named: no verdict is given until the user answers it, when you are asked again`);
  if (v.askerSessionId && v.askerSessionId === sessionId) throw new Error("this session asked for that delivery, so it can't judge it: a fresh session of the role does");
  const doc = await judgeReady(v);
  if (!doc) throw new Error(`this product's ${DOCUMENT[v.judge]} has no accepted text yet, or its role is off, so nothing is judged`);
  const rule = input.rule.trim();
  const why = input.why.trim();
  if (!rule) throw new Error(`name the section of the ${DOCUMENT[v.judge]} your verdict rests on as \`rule\`: every verdict is final and cites its rule`);
  if (input.verdict === "widen") {
    if (!input.trust) throw new Error(`a widen names the trust todo carrying your amendment as \`trust\`: file it first with file_trust, its body naming this delivery`);
    const trust = await store.getTodo(input.trust);
    if (!trust || trust.productId !== productId || trust.hold !== "trust" || trust.state !== "open") throw new Error(`${input.trust} is not an open trust todo on this product`);
    if ((await store.pendingAmendmentFor(trust.id))?.document !== v.judge) throw new Error(`${trust.ref} carries no amendment to the ${DOCUMENT[v.judge]} waiting on the user: draft one on it with draft_amendment`);
    const widened = await store.widenDeliveryVerdict(id, why, rule, sessionId, { id: trust.id, ref: trust.ref });
    if (!widened) throw new Error("that verdict was settled while you judged it");
    await recordVerdict(widened, doc, trust);
    return widened;
  }
  if (input.trust) throw new Error("only a widen names a trust todo");
  const settled = await store.judgeDeliveryVerdict(id, input.verdict, why, rule, sessionId);
  if (!settled) throw new Error("that verdict was settled while you judged it");
  await recordVerdict(settled, doc, null);
  await afterSettled(settled);
  return settled;
}

/** Audit's line for a verdict: the role's, with its rule and its document as last accepted. */
async function recordVerdict(v: DeliveryVerdictHold, doc: { id: string; acceptedAt: string }, trust: Todo | null): Promise<void> {
  const store = await db();
  const change = `the delivery of ${v.target} at ${short(v.version)}`;
  const role = ROLE_LABEL[v.judge];
  await store.recordDecision({
    person: null,
    personName: role,
    asRole: role,
    asSource: `${DOCUMENT[v.judge]}: ${v.rule ?? "no rule named"}`,
    kind: "approval",
    verdict: v.verdict === "approve" ? "approve" : v.verdict === "decline" ? "decline" : null,
    what: v.verdict === "approve" ? `Approved ${change}` : v.verdict === "decline" ? `Declined ${change}` : `Asked the user to widen the ${DOCUMENT[v.judge]} for ${change}${trust ? ` (${trust.ref})` : ""}`,
    on: v.target,
    clientId: (await store.getProduct(v.productId))?.clientId ?? null,
    productId: v.productId,
    gate: `delivery-verdict:${v.id}`,
    group: null,
    policyDocId: doc.id,
    policyAcceptedAt: doc.acceptedAt,
  });
}

/**
 * Settled: a decline refuses the evaluated delivery at once, naming the
 * rule; then its asker hears. afk's promotion is nudged, and confirms an
 * approved one at its next tick; a session is told, and confirms again.
 */
async function afterSettled(v: DeliveryVerdictHold): Promise<void> {
  if (v.outcome === "declined") await refuseOnDecline(v).catch((e) => log.warn("verdicts", `delivery ${v.deliveryId} wasn't refused on its decline: ${(e as Error).message}`));
  await tellAsker(v).catch((e) => log.warn("verdicts", `the asker of delivery ${v.deliveryId} wasn't told: ${(e as Error).message}`));
}

/**
 * Refuse the evaluated delivery a decline names, saying why, as a refused
 * confirming call records it; nothing where it has already left `evaluated`.
 * What its evaluation holds on the target, such as a plan waiting on a
 * confirmation, a later evaluation of the target discards. The waits on a
 * delivery are read again at once.
 */
async function refuseOnDecline(v: DeliveryVerdictHold): Promise<void> {
  const store = await db();
  const refused = await store.updateDelivery(v.deliveryId, { state: "refused", judgement: declinedWords(v), finishedAt: new Date().toISOString() }, { from: "evaluated" });
  if (!refused) return;
  const { nudgeClock } = await import("../clock");
  nudgeClock("park sweep");
  nudgeClock("await sweep");
}

/** A decline as the refused delivery's judgement and the failed gate read it, row W2 of AFK-9415's plan. */
export function declinedWords(v: Pick<DeliveryVerdictHold, "judge" | "rule" | "why" | "note" | "verdict">): string {
  if (v.verdict === "widen") return `declined by the user, who declined the amendment ${JUDGE_WORD[v.judge]}'s widen named${v.note ? ` (${v.note})` : ""}`;
  return `declined by ${JUDGE_WORD[v.judge]}: ${v.rule ?? "no rule named"}${v.why ? ` (${v.why})` : ""}`;
}

export function settledMessage(v: DeliveryVerdictHold): string {
  if (v.outcome === "superseded") {
    return `The verdict that delivery ${v.deliveryId} of ${v.target} at ${short(v.version)} waited on will never be given: ${v.note ?? "the target was evaluated again with another change set"}. Nothing ran, and there is nothing of it to confirm; evaluate the target again for what it should run now.`;
  }
  if (v.outcome === "approved") {
    return `${JUDGE_WORD[v.judge].replace(/^t/, "T")} approved the delivery of ${v.target} at ${short(v.version)} under the rule ${v.rule} of its ${DOCUMENT[v.judge]}. Confirm delivery ${v.deliveryId} again with the same change set: it goes, or waits on the user's card where it deletes something that holds data.`;
  }
  return `The delivery of ${v.target} at ${short(v.version)} (delivery ${v.deliveryId}) was refused, ${declinedWords(v)}. Nothing ran, and this exact change set never will.`;
}

/**
 * Tell the asker how its verdict was settled, once. The claim is taken at
 * `at` before the words go, and the ops manager's event carries it, so the
 * lost-tells sweep puts it back where that session came up and never
 * heard it, and a refusal the door hears puts it back here (AFK-9711). The
 * claim stays outside `say`, with no `untell`: the door's `already-live`
 * retry runs `untell`, then tells again under the claim it cleared. A Do's
 * tell is `sessionTells`', whose saved message its revive tells first.
 */
async function tellAsker(v: DeliveryVerdictHold): Promise<boolean> {
  const store = await db();
  const at = new Date().toISOString();
  if (!(await store.markVerdictTold(v.id, at))) return false;
  try {
    if (v.askerJob === AFK_PROMOTION_JOB) {
      const { nudgeClock } = await import("../clock");
      nudgeClock(PROMOTE_CLOCK);
      return true;
    }
    const payload = { verdict: v.id, outcome: v.outcome, delivery: v.deliveryId };
    if (v.askerJob === "ops_manager") {
      const { roleWakes } = await import("../role-wakes");
      const event = withStamp("delivery_verdict_settled", payload, { kind: "delivery-verdict", verdict: v.id, leg: "told", at });
      const r = await roleWakes.tell({ roleOf: { productId: v.productId, job: "ops_manager" } }, async () => ({ message: platformText(settledMessage(v)), event }), {
        key: `delivery_verdict_settled:${v.id}`,
        ifAway: "wake",
        wake: { label: verdictWakeTitle(v), attended: false },
        // A failed start, or a held run refused at the turn end, is told again by the sweep.
        settled: async (r) => {
          if ("refused" in r) await store.unmarkVerdictToldAt(v.id, at);
        },
      });
      if ("told" in r || "woke" in r || "held" in r) return true;
      await store.unmarkVerdictToldAt(v.id, at);
      return false;
    }
    const event = { type: "delivery_verdict_settled", payload };
    if (!v.askerSessionId) return true;
    const { sessionTells } = await import("../session-tells");
    const asker = await sessionTells.askerOfSession(v.askerSessionId);
    if (!asker) return true;
    const r = await sessionTells.tellAsker(asker, () => platformText(settledMessage(v)), event);
    return r !== "gone";
  } catch (e) {
    await store.unmarkVerdictToldAt(v.id, at);
    throw e;
  }
}

/**
 * Settle what the user's answer to a widen's amendment means for the
 * verdicts waiting on it: Accept puts each to its role again, under the
 * amended document; Decline, or the trust todo closed with nothing
 * accepted, declines each. With a trust todo, only its verdicts.
 */
export async function settleVerdictWidenings(trustTodoId?: string): Promise<void> {
  const store = await db();
  for (const v of await store.wideningDeliveryVerdicts()) {
    if (trustTodoId && v.wideningTrustId !== trustTodoId) continue;
    try {
      const trust = v.wideningTrustId ? await store.getTodo(v.wideningTrustId) : null;
      const answered = trust ? await store.answeredAmendmentFor(trust.id) : null;
      const since = v.judgedAt ?? v.askedAt;
      const answer = answered?.document === v.judge && answered.answeredAt && answered.answeredAt >= since ? answered : null;
      if (answer?.outcome === "accepted") {
        const widened = await store.markVerdictWidened(v.id);
        if (widened) await askJudge(widened).catch(() => false);
        continue;
      }
      const closed = !trust || (trust.state !== "open" && !(await store.pendingAmendmentFor(trust.id)));
      if (answer?.outcome !== "rejected" && !closed) continue;
      const note = answer?.outcome === "rejected" ? (answer.note ?? `the amendment ${trust?.ref ?? ""} was declined`).trim() : `${trust?.ref ?? "its trust todo"} closed with no amendment accepted`;
      const declined = await store.declineVerdictWidening(v.id, note);
      if (declined) await afterSettled(declined);
    } catch (e) {
      log.warn("verdicts", `verdict ${v.id}'s widening wasn't settled: ${(e as Error).message}`);
    }
  }
}

/**
 * The sweep, on the lander's tick: a verdict never asked for (its role just
 * switched on, its document just accepted, a wake that never came up), a
 * widening the user has answered, an asker never told.
 */
export async function deliveryVerdictSweep(): Promise<void> {
  const store = await db();
  for (const v of await store.openDeliveryVerdicts()) {
    if (v.verdict || v.judgeAskedAt) continue;
    await askJudge(v).catch(() => false);
  }
  await settleVerdictWidenings();
  for (const v of await store.recentlySettledDeliveryVerdicts(new Date(Date.now() - VERDICT_RETELL_MS).toISOString())) {
    if (!v.toldAt) await tellAsker(v).catch(() => false);
  }
}

/** A wait in whole hours: "1 hour", "3 hours". */
function hours(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  return h === 1 ? "1 hour" : `${h} hours`;
}

/**
 * The Inbox's alerts for verdicts no role has given two hours after it was
 * asked, or after its widening was accepted (row W2), worded as a held
 * guarded file's (`guardrailItems` in hold.ts): naming the target, the wait
 * and the role, never the change set. Each leaves once a verdict is given.
 */
export async function deliveryVerdictItems(now = Date.now()): Promise<InboxItem[]> {
  const store = await db();
  const open = (await store.openDeliveryVerdicts()).filter((v) => !v.verdict && now - Date.parse(v.widenedAt ?? v.askedAt) >= DELIVERY_VERDICT_ALERT_MS);
  const items: InboxItem[] = [];
  for (const v of open) {
    const product = await store.getProduct(v.productId);
    if (!product) continue;
    const since = Date.parse(v.widenedAt ?? v.askedAt);
    const waiting = hours(now - since);
    const role = ROLE_LABEL[v.judge];
    const off = !product.rolesOn.includes(v.judge);
    items.push({
      ref: null,
      product: { id: product.id, name: product.name },
      client: null,
      count: 1,
      due: null,
      unblocks: [],
      behind: 0,
      settled: null,
      key: `alert:delivery-verdict-${v.id}`,
      kind: "alert",
      title: `The delivery of ${v.target} at ${short(v.version)} has had no verdict for ${waiting}`,
      from: { lead: "afk", trail: null },
      subject: "No delivery verdict",
      snippet: `${product.name}'s ${role} has given no verdict on it`,
      at: new Date(since + DELIVERY_VERDICT_ALERT_MS).toISOString(),
      unread: false,
      alert: {
        id: `delivery-verdict-${v.id}`,
        body: [
          `The delivery of ${v.target} at ${short(v.version)} waits for a verdict from ${product.name}'s ${role}, and has waited ${waiting}${v.widenedAt ? " since its widening was accepted" : ""}.`,
          off
            ? `${product.name}'s ${role} is off, so nothing can judge it. Switch the role on from its page.`
            : `The ${role} has been asked for its verdict and hasn't given one. Open the ${role}'s page to see whether its session is running.`,
          `Nobody can answer the delivery itself here: only the ${role} judges it. This leaves the Inbox once it does.`,
        ],
      },
    });
  }
  return items;
}

/** The verdicts a product's open evaluation waits on, by delivery: what the cluster hold's line and Releases read. */
export async function openVerdictsByDelivery(productId: string): Promise<Map<string, DeliveryVerdictHold[]>> {
  const out = new Map<string, DeliveryVerdictHold[]>();
  for (const v of await (await db()).openDeliveryVerdicts(productId)) out.set(v.deliveryId, [...(out.get(v.deliveryId) ?? []), v]);
  return out;
}
