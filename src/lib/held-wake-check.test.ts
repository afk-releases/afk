import { describe, expect, it } from "vitest";
import type { Product } from "./domain/products";
import { checkHeldWakes, HELD_LINE_MS, type HeldWakeCheckWorld } from "./held-wake-check";
import type { FindingTell } from "./findings";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";
import { passSpellHolder, passSpellReason } from "./domain/delivery-chains";

/**
 * The held-wake check (AFK-8391): a role's wakes refused `already-live` by
 * one holder at rest for two hours reach afk's ops manager once, naming the
 * role, the product, since when and the holder; a new holder, two quiet
 * hours or a refusal mid-turn start a new spell (rule 2.17); a spell held by
 * afk's own ops manager goes to afk's tech lead.
 */

const store = openStore(TEST_DB);
const H = 3_600_000;
const T0 = Date.parse("2026-11-20T08:12:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
let boards = 0;

async function board(rolesOn: string[] = ["ops_manager", "tech_lead"]) {
  const n = ++boards;
  const afk = { id: `afk-${n}`, slug: "afk", name: "afk", status: "active", rolesOn } as unknown as Product;
  const other = `other-${n}`;
  const told: { productId: string; job: string; message: string; payload: unknown }[] = [];
  /** The stamps of words a lost session took with it. */
  const lost: string[] = [];
  /** How the door answers: `told`, or `lost`, a woken session a restart takes before its first turn. */
  let door: "told" | "lost" = "told";
  const tell: FindingTell = async (productId, job, say) => {
    const words = await say();
    if (!words) return "dropped";
    if (door === "told") told.push({ productId, job, message: words.message, payload: words.event.payload });
    else lost.push((words.event.payload as { told: { at: string } }).told.at);
    return door === "told" ? "told" : "woke";
  };
  const mine = (h: { ownerId: string }) => h.ownerId === afk.id || h.ownerId === other;
  const world: HeldWakeCheckWorld = {
    // The suite's store is shared: this board reads its own products' spells alone.
    dueHeldWakes: async (span) => (await store.dueHeldWakes(span)).filter(mine),
    claimHeldWakes: store.claimHeldWakes,
    unclaimHeldWakes: store.unclaimHeldWakes,
    pruneHeldWakes: async () => {},
    afkProduct: async () => afk,
    productName: async (id) => (id === afk.id ? "afk" : id === other ? "Shop" : null),
    sessionRef: async (id) => `REF-${id}`,
    tell,
  };
  const refuse = async (o: { ownerId?: string; job?: string; holder?: string; ms: number; label?: string; atRest?: boolean }) =>
    await store.noteHeldWake({
      ownerId: o.ownerId ?? other,
      job: o.job ?? "security_lead",
      holder: o.holder ?? `s-${n}`,
      at: at(o.ms),
      label: o.label ?? "Security pass",
      holderStatus: o.atRest === false ? "running" : "idle",
      atRest: o.atRest ?? true,
    });
  const check = async (ms: number) => (await checkHeldWakes(world, new Date(T0 + ms))).reached;
  /** A refusal of the codebase pass on `other` into the pass's own spell (AFK-9568), as `logRefusal` notes it: `status` the reason, `atRest` false where it breaks the spell. */
  const refusePass = async (o: { ms: number; status: string; atRest?: boolean }) =>
    await store.noteHeldWake({ ownerId: other, job: "tech_lead", holder: passSpellHolder("architecture"), at: at(o.ms), label: "Codebase pass", holderStatus: o.status, atRest: o.atRest ?? true });
  return { afk, other, told, lost, world, refuse, refusePass, check, n, lose: (v: boolean) => (door = v ? "lost" : "told") };
}

describe("checkHeldWakes", () => {
  it("tells afk's ops manager once a spell's own refusals span two hours, naming the role, the product, since when and the holder", async () => {
    const b = await board();
    await b.refuse({ ms: 0 });
    await b.refuse({ ms: H });
    await b.refuse({ ms: HELD_LINE_MS - 60_000 });
    // 1 h 59 min of refusals, read long after: the clock's now counts for nothing.
    expect(await b.check(10 * H)).toBe(0);
    expect(b.told).toEqual([]);

    await b.refuse({ ms: HELD_LINE_MS, label: "Weekly security pass" });
    expect(await b.check(HELD_LINE_MS)).toBe(1);
    expect(b.told).toHaveLength(1);
    expect(b.told[0]).toMatchObject({ productId: b.afk.id, job: "ops_manager" });
    expect(b.told[0].message).toContain(`- security_lead's Weekly security pass wake on Shop: refused already-live from ${at(0)} to ${at(HELD_LINE_MS)}, held by its live session REF-s-${b.n} (idle).`);
    expect(b.told[0].payload).toMatchObject({ held: [{ ownerId: b.other, job: "security_lead", holder: `s-${b.n}`, since: at(0) }], told: { kind: "finding", reading: "wake", role: "ops_manager" } });

    // The next tick, and the spell's later refusals within the hold, tell nobody.
    expect(await b.check(HELD_LINE_MS + 5 * 60_000)).toBe(0);
    await b.refuse({ ms: 3 * H });
    expect(await b.check(3 * H)).toBe(0);
    expect(b.told).toHaveLength(1);
  });

  it("starts a new spell for a new holder, and for the same holder back after two quiet hours", async () => {
    const b = await board();
    await b.refuse({ ms: 0 });
    await b.refuse({ ms: H });
    await b.refuse({ ms: 2 * H });
    expect(await b.check(2 * H)).toBe(1);

    // Another session now holds the role: a new cause, told on its own two hours.
    await b.refuse({ ms: 3 * H, holder: `t-${b.n}` });
    await b.refuse({ ms: 4 * H, holder: `t-${b.n}` });
    expect(await b.check(4 * H)).toBe(0);
    await b.refuse({ ms: 5 * H, holder: `t-${b.n}` });
    expect(await b.check(5 * H)).toBe(1);
    expect(b.told[1].message).toContain(`held by its live session REF-t-${b.n}`);

    // The first holder refuses again after two quiet hours: a new spell, untold.
    await b.refuse({ ms: 4 * H + 1 });
    await b.refuse({ ms: 5 * H + 1 });
    await b.refuse({ ms: 6 * H + 1 });
    expect(await b.check(6 * H + 1)).toBe(1);
    expect(b.told[2].message).toContain(`from ${at(4 * H + 1)} to ${at(6 * H + 1)}, held by its live session REF-s-${b.n}`);
  });

  it("counts a spell only while its holder is at rest: one refusal mid-turn breaks it", async () => {
    const b = await board();
    await b.refuse({ ms: 0 });
    await b.refuse({ ms: H });
    // A person's message: the holder is mid-turn when the next wake is refused.
    await b.refuse({ ms: 1.5 * H, atRest: false });
    // A tick while it is mid-turn, past two hours from the first refusal, tells nothing.
    expect(await b.check(2.5 * H)).toBe(0);
    await b.refuse({ ms: 2.5 * H, atRest: false });
    expect(await b.check(2.5 * H)).toBe(0);
    // At rest again: a new spell from here, not from the first refusal.
    await b.refuse({ ms: 3 * H });
    expect(await b.check(3 * H)).toBe(0);
    await b.refuse({ ms: 4.5 * H });
    expect(await b.check(4.5 * H)).toBe(0);
    await b.refuse({ ms: 5 * H });
    expect(await b.check(5 * H)).toBe(1);
    expect(b.told[0].message).toContain(`from ${at(3 * H)} to ${at(5 * H)}`);
  });

  it("tells afk's tech lead of a spell held by afk's own ops manager, each hearer claiming only its own", async () => {
    const b = await board();
    for (const ms of [0, H, 2 * H]) {
      await b.refuse({ ownerId: b.afk.id, job: "ops_manager", holder: `ops-${b.n}`, label: "Events", ms });
      await b.refuse({ ms });
    }
    expect(await b.check(2 * H)).toBe(2);
    expect(b.told.map((t) => t.job).sort()).toEqual(["ops_manager", "tech_lead"]);
    const to = (job: string) => b.told.find((t) => t.job === job)!;
    expect(to("tech_lead").message).toContain(`ops_manager's Events wake on afk`);
    expect(to("tech_lead").message).not.toContain("Shop");
    expect(to("ops_manager").message).toContain("wake on Shop");
    expect(to("ops_manager").message).not.toContain("Events wake");
    expect(await b.check(2 * H + 5 * 60_000)).toBe(0);

    // With afk's tech lead off, nobody hears of afk's own ops manager holding the role, and the spell stays untold.
    const c = await board(["ops_manager"]);
    for (const ms of [0, H, 2 * H]) await c.refuse({ ownerId: c.afk.id, job: "ops_manager", holder: `ops-${c.n}`, ms });
    expect(await c.check(2 * H)).toBe(0);
    expect(await c.world.dueHeldWakes(HELD_LINE_MS)).toHaveLength(1);
  });

  it("tells again after a restart takes the woken session before its first turn, on a spell on another product", async () => {
    const b = await board();
    for (const ms of [0, H, 2 * H]) await b.refuse({ ms });
    b.lose(true);
    expect(await b.check(2 * H)).toBe(1);
    expect(await b.world.dueHeldWakes(HELD_LINE_MS)).toEqual([]);
    // The boot sweep reads the stamp off the woken session's event, on afk's product, and puts it back.
    b.lose(false);
    expect(b.lost).toHaveLength(1);
    expect(await store.unclaimFindingStamp("wake", "ops_manager", b.lost[0], b.afk.id)).toBe(1);
    expect(await b.check(2 * H + 5 * 60_000)).toBe(1);
    expect(b.told).toHaveLength(1);
    expect(b.told[0].message).toContain("wake on Shop");
  });
});

/**
 * A scheduled pass's own spell (AFK-9568): refused by one session or cause
 * after another, kept under `pass:<kind>`, so changing holders make one
 * spell, told once at two hours in words of its own; a refusal that
 * explains the wait breaks it.
 */
describe("checkHeldWakes on a pass's spell", () => {
  it("counts one spell across a resting pass, adoption and the single flight, telling it once at two hours with the reasons and the refusing pass", async () => {
    const b = await board();
    await b.refusePass({ ms: 0, status: passSpellReason("already-live", "pass-a") });
    await b.refusePass({ ms: H, status: passSpellReason("adopting") });
    await b.refusePass({ ms: 1.5 * H, status: passSpellReason("already-live") });
    await b.refusePass({ ms: HELD_LINE_MS - 60_000, status: passSpellReason("already-live", "pass-b") });
    expect(await b.check(HELD_LINE_MS)).toBe(0);
    await b.refusePass({ ms: HELD_LINE_MS, status: passSpellReason("already-live", "pass-a") });
    expect(await b.check(HELD_LINE_MS)).toBe(1);
    expect(b.told).toHaveLength(1);
    expect(b.told[0]).toMatchObject({ productId: b.afk.id, job: "ops_manager" });
    const words = b.told[0].message;
    expect(words).toContain("A scheduled pass has been due for two hours or more");
    expect(words).not.toContain("each time held by a live session of that role that was not mid-turn");
    expect(words).toContain(
      `- tech_lead's Codebase pass on Shop: due and refused from ${at(0)} to ${at(HELD_LINE_MS)}, held by its live pass REF-pass-a, resting; while the server adopted its runners after a restart; while another wake of its role was under way; held by its live pass REF-pass-b, resting.`,
    );
    // The words name no session for the pass's own holder.
    expect(words).not.toContain("REF-pass:");
    expect(b.told[0].payload).toMatchObject({ held: [{ ownerId: b.other, job: "tech_lead", holder: "pass:architecture", since: at(0) }] });
    expect(await b.check(HELD_LINE_MS + 5 * 60_000)).toBe(0);
  });

  it.each(["money", "paused", "held"])("breaks a pass's spell at a %s refusal, starting a new one at the next refusal that counts", async (reason) => {
    const b = await board();
    await b.refusePass({ ms: 0, status: "adopting" });
    await b.refusePass({ ms: H, status: "adopting" });
    await b.refusePass({ ms: 1.5 * H, status: reason, atRest: false });
    expect(await b.check(2.5 * H)).toBe(0);
    await b.refusePass({ ms: 2.5 * H, status: "already-live" });
    await b.refusePass({ ms: 4 * H, status: "already-live" });
    expect(await b.check(4 * H)).toBe(0);
    await b.refusePass({ ms: 4.5 * H, status: "already-live" });
    expect(await b.check(4.5 * H)).toBe(1);
    expect(b.told[0].message).toContain(`due and refused from ${at(2.5 * H)} to ${at(4.5 * H)}, while another wake of its role was under way.`);
  });

  it("breaks a pass's spell where a pass of its kind refuses mid-turn, the pass running", async () => {
    const b = await board();
    await b.refusePass({ ms: 0, status: "adopting" });
    await b.refusePass({ ms: H, status: passSpellReason("already-live", "pass-a"), atRest: false });
    await b.refusePass({ ms: 2 * H, status: "adopting" });
    expect(await b.check(2 * H)).toBe(0);
  });

  it("leaves a wake's per-holder spell beside a pass's spell on the same role, both told in one tell", async () => {
    const b = await board();
    for (const ms of [0, H, 2 * H]) {
      await b.refuse({ ms, job: "tech_lead", label: "Events" });
      await b.refusePass({ ms, status: "adopting" });
    }
    expect(await b.check(2 * H)).toBe(2);
    expect(b.told).toHaveLength(1);
    const words = b.told[0].message;
    expect(words).toContain(`- tech_lead's Events wake on Shop: refused already-live from ${at(0)} to ${at(2 * H)}, held by its live session REF-s-${b.n} (idle).`);
    expect(words).toContain(`- tech_lead's Codebase pass on Shop: due and refused from ${at(0)} to ${at(2 * H)}, while the server adopted its runners after a restart.`);
    expect(b.told[0].payload).toMatchObject({ held: expect.arrayContaining([expect.objectContaining({ holder: `s-${b.n}` }), expect.objectContaining({ holder: "pass:architecture" })]) });
  });

  it("tells a pass's spell on another product again after a restart takes the woken session before its first turn", async () => {
    const b = await board();
    for (const ms of [0, H, 2 * H]) await b.refusePass({ ms, status: "adopting" });
    b.lose(true);
    expect(await b.check(2 * H)).toBe(1);
    expect(await b.world.dueHeldWakes(HELD_LINE_MS)).toEqual([]);
    b.lose(false);
    expect(b.lost).toHaveLength(1);
    expect(await store.unclaimFindingStamp("wake", "ops_manager", b.lost[0], b.afk.id)).toBe(1);
    expect(await b.check(2 * H + 5 * 60_000)).toBe(1);
    expect(b.told).toHaveLength(1);
    expect(b.told[0].message).toContain("Codebase pass on Shop");
  });
});
