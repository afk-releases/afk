import { afterEach, describe, expect, it, vi } from "vitest";
import { appendSessionEvent, createSession, reconcileDeadSessions, recordSessionStatus } from "@/lib/store/bound/sessions";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { getEgressSuggestion, noteEgressSuggestion } from "@/lib/store/bound/egress";
import { roleWordsDue } from "@/lib/store/bound/do-messages";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import type { RoleJob } from "./domain/jobs";
import type { OpsTell } from "./ops-tell";
import { wakeForOpsChecks } from "./ask-check-sweep";
import { tickProduct, type DeliveryLeadWorld } from "./delivery-lead-sweep";
import { askToJudge } from "./gateway/suggestions";
import { tellRole } from "./role-words";
import { roleWakes } from "./role-wakes";
import { putBackLostTells } from "./lost-tells";
import { LOST_TELLS, sweepLostTells } from "./lost-tells-sweep";
import * as sessionsStore from "@/lib/store/bound/sessions";
import { platformPutBack } from "./lost-tells";
import { carriesStamp, stampKey, stampKeys, TOLD_EVENTS, withStamp, type ToldStamp } from "./told-stamp";
import { platformText } from "./platform-text";
import { draftAmendment, getAmendment, settleAmendment } from "@/lib/store/bound/amendments";
import type { AmendedDocument } from "./domain/amendments";
import { sweepAmendmentRetries } from "./amendment-retry-sweep";
import { tellOwnerOfAmendments } from "./sitting";

/**
 * Four more tellers a restart can take before the woken session's first
 * turn (AFK-5661): the ask checks' daily wake, the Delivery lead's wakes,
 * the egress suggestions' ask and a role's saved words. Each carries its
 * stamp as `told` on the event its words write, the boot sweep puts it back
 * from there, and the teller's next tick tells again.
 */

afterEach(() => vi.restoreAllMocks());

let n = 0;

async function aProduct(role: RoleJob) {
  const p = await createProduct(`Lost tells ${++n} ${Math.random().toString(36).slice(2)}`);
  return await setProductRole(p.id, role, true);
}

/** The session the words woke, as the store keeps it with their event, then a restart's boot sweep over it before its first turn. */
async function restartTakes(productId: string, job: RoleJob, event: { type: string; payload: unknown }): Promise<number> {
  const row = await createSession("product", productId, "Woken", job);
  await appendSessionEvent(row.id, event.type, event.payload);
  await recordSessionStatus(row.id, "starting");
  const { ended, errored } = await reconcileDeadSessions([]);
  return await putBackLostTells([...ended, ...errored]);
}

/** `roleWakes.tell` as a wake that went out: says, settles as woken, and keeps the event said. */
function wakesWith() {
  const said: { type: string; payload: unknown }[] = [];
  vi.spyOn(roleWakes, "tell").mockImplementation(async (_to, say, opts) => {
    const words = await say(null);
    if (!words) return { dropped: "nothing to say" };
    said.push(words.event);
    const r = { woke: `woken-${said.length}` };
    await opts.settled?.(r);
    return r;
  });
  return said;
}

describe("the ask checks' daily wake", () => {
  it("is woken again on the next tick once a restart takes its session before the first turn", async () => {
    const product = await aProduct("ops_manager");
    const work = await createTodo(product.id, "work", BY_HUMAN);
    await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Sign the agreement",
      body: "",
      action: "sign the agreement",
      check: { kind: "assembly", check: "the agreement shows as signed" },
      filedBy: { creator: "agent" },
      forTodos: [work.ref],
    });
    const said: { type: string; payload: unknown }[] = [];
    const tell: OpsTell = async (_id, _how, say, settled) => {
      const words = await say("ops");
      if (words) said.push(words.event);
      await settled({ woke: "ops" });
      return { woke: "ops" };
    };
    const at = new Date("2026-11-09T09:00:00.000Z");
    expect(await wakeForOpsChecks({ tell }, at)).toContain(product.id);
    expect(await wakeForOpsChecks({ tell }, new Date(at.getTime() + 60_000))).not.toContain(product.id);

    expect(await restartTakes(product.id, "ops_manager", said[0])).toBe(1);
    expect(await wakeForOpsChecks({ tell }, new Date(at.getTime() + 120_000))).toContain(product.id);
  });
});

describe("the Delivery lead's wakes", () => {
  it("drafts its standard again on the next tick once a restart takes the wake before the first turn", async () => {
    const product = await aProduct("delivery_lead");
    const events: { type: string; payload: unknown }[] = [];
    const w: DeliveryLeadWorld = {
      wake: async (_productId, _label, _task, event) => {
        events.push(event);
        return { ok: true, sessionId: `lead-${events.length}` };
      },
      ifStartFails: () => {},
      tell: async () => {},
    };
    const now = new Date();
    expect(await tickProduct(product, now, w)).toBe("drafting");
    expect(await tickProduct(product, new Date(now.getTime() + 60_000), w)).toBeNull();
    expect(events[0].type).toBe("delivery_lead_wake");

    expect(await restartTakes(product.id, "delivery_lead", events[0])).toBe(1);
    expect(await tickProduct(product, new Date(now.getTime() + 120_000), w)).toBe("drafting");
    // The stamp the second wake wrote is a later tick's, so the first one's put-back leaves it.
    expect(await restartTakes(product.id, "delivery_lead", events[0])).toBe(0);
  });
});

describe("the Delivery lead's wake across an OpenBao outage (AFK-6122)", () => {
  it("is put back once OpenBao is back, and a re-wake that then fails on something else runs its own undo, once", async () => {
    const product = await aProduct("delivery_lead");
    const events: { type: string; payload: unknown }[] = [];
    const undos: (() => Promise<void>)[] = [];
    const w: DeliveryLeadWorld = {
      wake: async (_productId, _label, _task, event) => {
        events.push(event);
        return { ok: true, sessionId: `lead-${events.length}` };
      },
      ifStartFails: (_id, undo) => void undos.push(undo),
      tell: async () => {},
    };
    const now = new Date();
    const at = (ms: number) => new Date(now.getTime() + ms);
    expect(await tickProduct(product, now, w)).toBe("drafting");
    // Its session's start fails on an outage: the running server puts nothing back.
    const row = await createSession("product", product.id, "Woken", "delivery_lead");
    await appendSessionEvent(row.id, events[0].type, events[0].payload);
    await appendSessionEvent(row.id, "error", { message: "OpenBao at http://127.0.0.1:8200 is unreachable." });
    await recordSessionStatus(row.id, "error");
    expect(await tickProduct(product, at(60_000), w)).toBeNull();

    const sweep = (bao: "ok" | "sealed") =>
      sweepLostTells(at(LOST_TELLS.graceMs + 60_000), {
        ...sessionsStore,
        ...platformPutBack,
        liveStatus: () => null,
        reviving: () => false,
        adoptionSettled: () => true,
        openBao: () => ({ state: bao, at: at(30_000).toISOString(), since: now.toISOString(), alerting: false }),
      });
    expect(await sweep("sealed")).toBe(0);
    expect(await sweep("ok")).toBe(1);
    expect(await tickProduct(product, at(120_000), w)).toBe("drafting");
    expect(undos).toHaveLength(2);
    // That re-wake's start fails on something else: its own undo, once, and the next tick drafts again.
    await undos[1]();
    expect(await tickProduct(product, at(180_000), w)).toBe("drafting");
    expect(await tickProduct(product, at(240_000), w)).toBeNull();
    expect(await sweep("ok")).toBe(0);
  });
});

describe("the egress suggestions' ask", () => {
  it("asks the Security lead again once a restart takes the wake before the first turn", async () => {
    const product = await aProduct("security_lead");
    await noteEgressSuggestion({ productId: product.id, host: "docs.example.org", fetches: 5, days: 3, lastAt: new Date().toISOString() });
    const said = wakesWith();
    expect(await askToJudge(product.id)).toBe(true);
    expect((await getEgressSuggestion(product.id, "docs.example.org"))?.askedAt).not.toBeNull();
    expect(await askToJudge(product.id)).toBe(false);

    expect(await restartTakes(product.id, "security_lead", said[0])).toBe(1);
    expect((await getEgressSuggestion(product.id, "docs.example.org"))?.askedAt).toBeNull();
    expect(await askToJudge(product.id)).toBe(true);
    expect(said).toHaveLength(2);
  });
});

describe("a role's saved words", () => {
  it("are owed again once a restart takes the wake before the first turn, and not doubled", async () => {
    const product = await aProduct("ops_manager");
    const said = wakesWith();
    const far = () => new Date(Date.now() + 3_600_000).toISOString();
    const owed = async () => (await roleWordsDue(far(), far())).filter((w) => w.productId === product.id);
    await tellRole(
      { productId: product.id, job: "ops_manager" },
      "ask_sent_back:FIX-1",
      { message: platformText("The user sent back FIX-1."), event: { type: "ask_sent_back", payload: { todo: "FIX-1" } } },
      { wakeLabel: "Ask sent back" },
    );
    expect(await owed()).toEqual([]);

    expect(await restartTakes(product.id, "ops_manager", said[0])).toBe(1);
    const again = await owed();
    expect(again.map((w) => [w.key, w.message, w.event, w.wakeLabel])).toEqual([
      ["ask_sent_back:FIX-1", "The user sent back FIX-1.", { type: "ask_sent_back", payload: { todo: "FIX-1" } }, "Ask sent back"],
    ]);
    // Owed already, so a second put-back of the same words saves nothing.
    expect(await restartTakes(product.id, "ops_manager", said[0])).toBe(0);
  });

  it("keep a teller's own stamp where the words carry one, so its put-back tells them again", async () => {
    const product = await aProduct("architect");
    const said = wakesWith();
    const release = { kind: "release", relationship: "rel-1", release: "v2", at: "2026-11-09T09:00:00.000Z" } as const;
    await tellRole(
      { productId: product.id, job: "architect" },
      "contract_release:rel-1",
      { message: platformText("A release upstream."), event: withStamp("contract_release", { relationship: "rel-1" }, release) },
      { wakeLabel: "A release upstream" },
    );
    expect(said[0]).toEqual({ type: "contract_release", payload: { relationship: "rel-1", told: release } });
  });
});

describe("what the lost-tells sweep reads of them (AFK-5650)", () => {
  it("lists each event type they write, and keys each stamp by what it is about", () => {
    for (const type of ["ask_checks_due", "delivery_lead_wake", "egress_suggestions", "ask_sent_back", "architect_drift", "replay_slow", "amendments_answered", "explorations_handed_on"]) {
      expect(TOLD_EVENTS).toContain(type);
    }
    const at = "2026-11-09T09:00:00.000Z";
    const stamps: ToldStamp[] = [
      { kind: "ask-checks", at, prev: null },
      { kind: "delivery-lead", stamp: { daily: true, seenAt: at }, at, before: null },
      { kind: "egress-asked", hosts: ["b.example", "a.example"], at },
      { kind: "role-words", job: "ops_manager", key: "ask_sent_back:FIX-1", message: "m", event: { type: "ask_sent_back", payload: {} }, wakeLabel: "l" },
      { kind: "amendments", document: "security_lead", ids: ["b", "a"], at },
      { kind: "hand-on", entries: [{ id: 12, prev: null }, { id: 3, prev: at }], at },
    ];
    expect(stamps.map(stampKey)).toEqual([
      "ask-checks",
      "delivery-lead:daily",
      "egress-asked:a.example,b.example",
      "role-words:ops_manager:ask_sent_back:FIX-1",
      "amendments:security_lead:a,b",
      "hand-on:3,12",
    ]);
    // The bound holds per amendment (AFK-9962) and per handed-on entry (AFK-10210), and per stamp for every other kind.
    expect(stamps.map(stampKeys)).toEqual([
      ["ask-checks"],
      ["delivery-lead:daily"],
      ["egress-asked:a.example,b.example"],
      ["role-words:ops_manager:ask_sent_back:FIX-1"],
      ["amendments:security_lead:b", "amendments:security_lead:a"],
      ["hand-on:12", "hand-on:3"],
    ]);
  });
});

/**
 * Answers to a signed document's amendments (AFK-8435): each teller claims
 * the answers told as it says them, and carries the claim as an `amendments`
 * stamp, so a woken role that never hears them has them put back, and the
 * amendment retry sweep's next tick tells each once.
 */
describe("an amendment's answers", () => {
  /** An amendment of `document`, answered by a person, on a trust todo of its own. */
  async function answered(document: AmendedDocument) {
    const job: RoleJob = document;
    const product = await aProduct(job);
    const { hold: trust } = await fileHold({ productId: product.id, hold: "trust", title: "Widen it", body: "Why.", action: null, check: null, filedBy: BY_HUMAN, forTodos: [] });
    const a = await draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: null, oldString: "old", newString: "new", replaceAll: false, document });
    await settleAmendment(a.id, "rejected", "not yet", null);
    // The retry sweep's tick, over this product alone.
    const retry = () => sweepAmendmentRetries({ tell: (productId, whose) => (productId === product.id ? tellOwnerOfAmendments(productId, whose) : Promise.resolve()) });
    return { product, job, trust, amendment: a, retry };
  }

  const sweepWorld = (bao: "ok" | "sealed" | null, since: Date) => ({
    ...sessionsStore,
    ...platformPutBack,
    liveStatus: () => null,
    reviving: () => false,
    adoptionSettled: () => true,
    openBao: () => (bao ? { state: bao, at: new Date(since.getTime() + 30_000).toISOString(), since: since.toISOString(), alerting: false } : null),
  });
  const sweepAfterGrace = (now: Date, bao: "ok" | "sealed" | null = null) => sweepLostTells(new Date(now.getTime() + LOST_TELLS.graceMs + 60_000), sweepWorld(bao, now));

  it("are told again once a restart takes the Security lead's wake before its first turn, and once only", async () => {
    const { product, job, trust, amendment, retry } = await answered("security_lead");
    const said = wakesWith();
    await retry();
    expect(said).toHaveLength(1);
    expect(said[0].type).toBe("amendments_answered");
    expect(carriesStamp(said[0])).toBe(true);
    const told = (said[0].payload as { told: ToldStamp }).told;
    expect(told).toMatchObject({ kind: "amendments", document: "security_lead", ids: [amendment.id] });
    expect((said[0].payload as { amendments: unknown }).amendments).toEqual([{ trust: trust.ref, outcome: "rejected" }]);
    await retry();
    expect(said).toHaveLength(1);

    expect(await restartTakes(product.id, job, said[0])).toBe(1);
    expect((await getAmendment(amendment.id))?.toldAt).toBeNull();
    await retry();
    await retry();
    expect(said).toHaveLength(2);
    expect((said[1].payload as { amendments: unknown }).amendments).toEqual([{ trust: trust.ref, outcome: "rejected" }]);

    // The first tell's put-back, after the second claim of the same answer, changes nothing.
    const reclaimed = (await getAmendment(amendment.id))?.toldAt;
    expect(reclaimed).not.toBeNull();
    expect(await restartTakes(product.id, job, said[0])).toBe(0);
    expect((await getAmendment(amendment.id))?.toldAt).toBe(reclaimed);
    await retry();
    expect(said).toHaveLength(2);
  });

  it("are told again once the ops manager's session came up and ended without hearing them", async () => {
    const { product, amendment, retry } = await answered("ops_manager");
    const said = wakesWith();
    const now = new Date();
    await retry();
    expect(said).toHaveLength(1);
    // It reached its first turn, then errored before the turn ended.
    const row = await createSession("product", product.id, "Woken", "ops_manager");
    await appendSessionEvent(row.id, said[0].type, said[0].payload);
    await recordSessionStatus(row.id, "starting");
    await sessionsStore.setSessionCliId(row.id, "cli-1");
    await recordSessionStatus(row.id, "error");

    expect(await sweepAfterGrace(now)).toBeGreaterThanOrEqual(1);
    expect((await getAmendment(amendment.id))?.toldAt).toBeNull();
    await retry();
    await retry();
    expect(said).toHaveLength(2);
    expect((said[1].payload as { told: ToldStamp }).told).toMatchObject({ kind: "amendments", ids: [amendment.id] });
  });

  /** A Security lead session the words went into, which reached its first turn and errored before the turn ended. */
  async function diesOn(productId: string, event: { type: string; payload: unknown }) {
    const row = await createSession("product", productId, "Woken", "security_lead");
    await appendSessionEvent(row.id, event.type, event.payload);
    await recordSessionStatus(row.id, "starting");
    await sessionsStore.setSessionCliId(row.id, "cli-1");
    await recordSessionStatus(row.id, "error");
    return row.id;
  }

  /** Another accepted amendment of the Security standard on `productId`, on a trust todo of its own. */
  async function accepted(productId: string) {
    const { hold: trust } = await fileHold({ productId, hold: "trust", title: `Widen it ${++n}`, body: "Why.", action: null, check: null, filedBy: BY_HUMAN, forTodos: [] });
    const a = await draftAmendment({ productId, trustTodoId: trust.id, sessionId: null, oldString: "old", newString: "new", replaceAll: false, document: "security_lead" });
    await settleAmendment(a.id, "accepted", null, null);
    return { trust, amendment: a };
  }

  it("are put back once each a day, the four told one at a time and then together, and a fifth lost later goes back once too (AFK-9962)", async () => {
    const product = await aProduct("security_lead");
    const retry = () => tellOwnerOfAmendments(product.id, "security_lead");
    const said = wakesWith();
    const now = new Date();
    const four = [];
    for (let i = 0; i < 4; i++) {
      four.push(await accepted(product.id));
      await retry();
      await diesOn(product.id, said.at(-1)!);
    }
    expect(said.map((e) => (e.payload as { told: ToldStamp }).told)).toEqual(four.map(({ amendment }) => expect.objectContaining({ ids: [amendment.id] })));
    expect(await sweepAfterGrace(now)).toBe(4);
    for (const { amendment } of four) expect((await getAmendment(amendment.id))?.toldAt).toBeNull();

    // The retry sweep tells the four as one message, which is lost too: each already went back today, so none goes back again.
    await retry();
    expect(said).toHaveLength(5);
    expect((said[4].payload as { told: ToldStamp }).told).toMatchObject({ ids: four.map(({ amendment }) => amendment.id) });
    const combined = await diesOn(product.id, said[4]);
    await sweepAfterGrace(new Date());
    expect((await sessionsStore.toldLostSince(now.toISOString())).filter((l) => l.sessionId === combined)).toEqual([]);
    for (const { amendment } of four) expect((await getAmendment(amendment.id))?.toldAt).not.toBeNull();
    await retry();
    expect(said).toHaveLength(5);

    // A fifth amendment of the same document, lost later the same day, goes back under a key of its own.
    const fifth = await accepted(product.id);
    await retry();
    expect((said[5].payload as { told: ToldStamp }).told).toMatchObject({ ids: [fifth.amendment.id] });
    const later = await diesOn(product.id, said[5]);
    expect(await sweepAfterGrace(new Date())).toBe(1);
    expect((await sessionsStore.toldLostSince(now.toISOString())).filter((l) => l.sessionId === later)).toEqual([
      expect.objectContaining({ keys: [`${product.id}:amendments:security_lead:${fifth.amendment.id}`] }),
    ]);
    expect((await getAmendment(fifth.amendment.id))?.toldAt).toBeNull();
    await retry();
    expect(said).toHaveLength(7);
    expect((said[6].payload as { told: ToldStamp }).told).toMatchObject({ ids: [fifth.amendment.id] });
  });

  it("puts back only those of a combined tell not yet put back that day (AFK-9962)", async () => {
    const product = await aProduct("security_lead");
    const retry = () => tellOwnerOfAmendments(product.id, "security_lead");
    const said = wakesWith();
    const now = new Date();
    const first = await accepted(product.id);
    await retry();
    await diesOn(product.id, said[0]);
    expect(await sweepAfterGrace(now)).toBe(1);
    const second = await accepted(product.id);
    await retry();
    expect((said[1].payload as { told: ToldStamp }).told).toMatchObject({ ids: [first.amendment.id, second.amendment.id] });
    await diesOn(product.id, said[1]);
    expect(await sweepAfterGrace(new Date())).toBe(1);
    expect((await getAmendment(first.amendment.id))?.toldAt).not.toBeNull();
    expect((await getAmendment(second.amendment.id))?.toldAt).toBeNull();
  });

  it("leaves told an amendment whose trust todo has closed when its tell is put back (AFK-9962)", async () => {
    const product = await aProduct("security_lead");
    const said = wakesWith();
    const now = new Date();
    const [open, closed] = [await accepted(product.id), await accepted(product.id)];
    await tellOwnerOfAmendments(product.id, "security_lead");
    expect((said[0].payload as { told: ToldStamp }).told).toMatchObject({ ids: [open.amendment.id, closed.amendment.id] });
    await setTodoState(BY_PLATFORM, closed.trust.id, "closed", "done");
    await diesOn(product.id, said[0]);
    expect(await sweepAfterGrace(now)).toBe(1);
    expect((await getAmendment(open.amendment.id))?.toldAt).toBeNull();
    expect((await getAmendment(closed.amendment.id))?.toldAt).not.toBeNull();
    await tellOwnerOfAmendments(product.id, "security_lead");
    expect((said[1].payload as { amendments: unknown }).amendments).toEqual([{ trust: open.trust.ref, outcome: "accepted" }]);
  });

  it("are told again once OpenBao is back, where an outage failed the tech lead's start", async () => {
    const { product, amendment, retry } = await answered("tech_lead");
    const said = wakesWith();
    const now = new Date();
    await retry();
    expect(said).toHaveLength(1);
    const row = await createSession("product", product.id, "Woken", "tech_lead");
    await appendSessionEvent(row.id, said[0].type, said[0].payload);
    await appendSessionEvent(row.id, "error", { message: "OpenBao at http://127.0.0.1:8200 is unreachable." });
    await recordSessionStatus(row.id, "error");

    await sweepAfterGrace(now, "sealed");
    expect((await getAmendment(amendment.id))?.toldAt).not.toBeNull();
    await retry();
    expect(said).toHaveLength(1);
    expect(await sweepAfterGrace(now, "ok")).toBeGreaterThanOrEqual(1);
    expect((await getAmendment(amendment.id))?.toldAt).toBeNull();
    await retry();
    await retry();
    expect(said).toHaveLength(2);
  });

  it("are put back by the door's undo only where the claim is still its own", async () => {
    const { amendment, retry } = await answered("delivery_lead");
    const undos: (() => Promise<void>)[] = [];
    let n = 0;
    vi.spyOn(roleWakes, "tell").mockImplementation(async (_to, say, opts) => {
      const words = await say(null);
      if (!words) return { dropped: "nothing to say" };
      undos.push(opts.untell!);
      return { woke: `woken-${++n}` };
    });
    await retry();
    await undos[0]();
    expect((await getAmendment(amendment.id))?.toldAt).toBeNull();
    await retry();
    const reclaimed = (await getAmendment(amendment.id))?.toldAt;
    // The first wake's undo, run again late, leaves the second claim alone.
    await undos[0]();
    expect((await getAmendment(amendment.id))?.toldAt).toBe(reclaimed);
    expect(n).toBe(2);
  });
});

/**
 * A session told its own disk is filling (AFK-9717): its `disk_filling`
 * carries the stamp, and putting it back ends that filling, so the next
 * reading past the share tells it again; a later filling is left alone.
 */
describe("a disk filling's tell, put back", () => {
  it("ends the filling it told where it is still the session's newest, and nothing else", async () => {
    const { putBackStamp } = await import("./lost-tells");
    const p = await aProduct("product_manager");
    const row = await createSession("product", p.id, "Filling", "product_manager");
    const since = "2026-11-24T10:00:00.000Z";
    const told: ToldStamp = { kind: "disk", session: row.id, since, level: "filling" };
    const event = withStamp("disk_filling", { level: "filling", since }, told);
    expect(carriesStamp(event)).toBe(true);
    expect(stampKey(told)).toBe(`disk:${row.id}:${since}:filling`);
    await appendSessionEvent(row.id, event.type, event.payload);
    expect((await sessionsStore.lastDiskEvent(row.id))?.type).toBe("disk_filling");
    expect(await putBackStamp(p.id, told)).toBe(1);
    expect((await sessionsStore.lastDiskEvent(row.id))?.type).toBe("disk_eased");
    expect(await putBackStamp(p.id, told)).toBe(0);
    // A later filling's tell is not the one put back.
    await appendSessionEvent(row.id, "disk_filling", { level: "filling", since: "2026-11-24T11:00:00.000Z", told: { ...told, since: "2026-11-24T11:00:00.000Z" } });
    expect(await putBackStamp(p.id, told)).toBe(0);
    expect((await sessionsStore.lastDiskEvent(row.id))?.type).toBe("disk_filling");
  });
});
