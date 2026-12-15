import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { roleWakes } from "./role-wakes";
import * as storeByEye from "@/lib/store/bound/by-eye";
import * as storeDeliveries from "@/lib/store/bound/deliveries";
import * as storeLandings from "@/lib/store/bound/landings";
import * as storeProducts from "@/lib/store/bound/products";
import * as storeSessions from "@/lib/store/bound/sessions";
import { PERSON_HEADER, runnerReaches } from "@/lib/sign-in";
import { byEyeEnvironment, byEyeItemOf, byEyeReachedAt, pressAccept, pressRedirect, pressSetUp, type ByEyeWorld } from "./by-eye";
import { BY_EYE_SWEEP_EVERY_MS, byEyeSweepDue, sweepByEye, type ByEyeSweepWorld } from "./by-eye-sweep";
import { type ByEyeCheck } from "./domain/activity";
import { ADDABLE_SLIDE_KINDS } from "./domain/demo-deck";
import { type Product } from "./domain/products";
import { byEyeTools } from "./tools/by-eye";
import { POST as setUpRoute } from "@/app/api/by-eye/[id]/set-up/route";
import { POST as acceptRoute } from "@/app/api/by-eye/[id]/accept/route";
import { POST as redirectRoute } from "@/app/api/by-eye/[id]/redirect/route";
import { API_ROUTES } from "./route-manifest";
import { BY_EYE_SET_UP_BOUND_MS, byEyeSetUpNow, setUpStateOf } from "./by-eye-set-up";
import { UX_MANAGER_OFF } from "./by-eye-words";
import { listDecisions } from "./store/bound/audit";
import { NOTE_MAX, tooLongWords } from "./typed-bounds";

/**
 * By-eye checks in the Inbox (AFK-1953): the store's one-waiting-per-item
 * rule, the daily sweep's due rule against landings and deliveries, the
 * three presses reaching the UX manager, and the presses refused to a
 * session. The UX manager's wake is a list this suite writes.
 */

const n = () => Math.random().toString(36).slice(2, 8);

async function uxProduct(): Promise<Product> {
  const product = await storeProducts.createProduct(`By eye ${n()}`);
  await storeProducts.setProductRole(product.id, "ux_manager", true);
  return (await storeProducts.getProduct(product.id))!;
}

/** A landing on the product, landed now; when, as the store stamped it. */
async function landed(productId: string): Promise<string> {
  const l = await storeLandings.createLanding({ productId, repoName: "app", sessionId: null, ref: "AFK-1", branch: `b-${n()}`, headSha: "abc" });
  await storeLandings.updateLanding(l.id, { state: "landed", landedSha: "abc" });
  return (await storeLandings.getLanding(l.id))!.endedAt!;
}

function sweepWorld() {
  const woken: { productId: string; task: string }[] = [];
  const w: ByEyeSweepWorld = {
    wake: async (productId, task) => {
      woken.push({ productId, task });
      return { ok: true, sessionId: "s1" };
    },
  };
  return { w, woken };
}

function pressWorld() {
  const told: { productId: string; key: string; task: string; type: string }[] = [];
  const w: ByEyeWorld = {
    tell: async (productId, key, task, type) => {
      told.push({ productId, key, task, type });
      return "wake";
    },
  };
  return { w, told };
}

async function aCheck(productId: string, item = `Drawer ${n()}`): Promise<ByEyeCheck> {
  return (await storeByEye.putByEyeCheck({
    productId,
    item,
    title: "Removing a drawer reads as one act",
    question: "Does removing a drawer read as one act?",
    bring: ["Your phone"],
    steps: ["Open Drawers", "Press Remove"],
    picture: null,
    surfaceRef: null,
    line: null,
    environment: "integration",
    setUp: "ux_manager",
    sessionId: null,
  }))!;
}

describe("by-eye checks in the store", () => {
  it("lets one check wait per item, and keeps a settled one as what that answer found", async () => {
    const product = await uxProduct();
    const first = await aCheck(product.id, "Drawer removal.");
    expect(first.item).toBe("Drawer removal");
    // The same item however it is cased, spaced or stopped.
    expect(await aCheck(product.id, "  drawer  Removal ")).toBeNull();
    expect((await storeByEye.waitingByEyeChecks()).some((c) => c.id === first.id)).toBe(true);

    const settled = (await storeByEye.settleByEyeCheck(first.id, "redirected", "No confirm step", { id: "p1", name: "Ada" }))!;
    expect(settled).toMatchObject({ outcome: "redirected", note: "No confirm step", settledBy: { id: "p1", name: "Ada" } });
    expect(await storeByEye.settleByEyeCheck(first.id, "accepted", null, null)).toBeNull();

    // Settled, the item may be put again, and the new one shows what the last answer found.
    const again = (await aCheck(product.id, "Drawer removal"))!;
    const item = await byEyeItemOf(again);
    expect(item.before.map((b) => [b.outcome, b.note])).toEqual([["redirected", "No confirm step"]]);
  });
});

describe("the daily by-eye sweep", () => {
  const now = new Date("2026-10-26T09:00:00.000Z");

  it("is due only with the UX manager on, after something reached its environment, and at most once a day", () => {
    const on = { rolesOn: ["ux_manager" as const] };
    expect(byEyeSweepDue({ rolesOn: [] }, null, "2026-10-26T08:00:00.000Z", now)).toBe(false);
    expect(byEyeSweepDue(on, null, null, now)).toBe(false);
    expect(byEyeSweepDue(on, null, "2026-10-20T08:00:00.000Z", now)).toBe(true);
    // Swept an hour ago: not again today, whatever has landed since.
    expect(byEyeSweepDue(on, "2026-10-26T08:00:00.000Z", "2026-10-26T08:30:00.000Z", now)).toBe(false);
    // Swept yesterday, nothing since: not due.
    const yesterday = new Date(now.getTime() - BY_EYE_SWEEP_EVERY_MS - 1).toISOString();
    expect(byEyeSweepDue(on, yesterday, "2026-10-24T08:00:00.000Z", now)).toBe(false);
    expect(byEyeSweepDue(on, yesterday, "2026-10-26T08:30:00.000Z", now)).toBe(true);
  });

  it("wakes the UX manager once for a landing on integration, and stamps its run", async () => {
    const product = await uxProduct();
    const quiet = await storeProducts.createProduct(`By eye off ${n()}`);
    const at = await landed(product.id);
    await landed(quiet.id);
    const later = new Date(Date.now() + 60_000);
    const { w, woken } = sweepWorld();
    await sweepByEye(later, w);
    const mine = woken.filter((x) => x.productId === product.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].task).toContain(`this product's main (its newest landing) at ${at}`);
    expect(mine[0].task).toContain("put_by_eye");
    expect(woken.some((x) => x.productId === quiet.id)).toBe(false);
    expect((await storeByEye.byEyeSweeps()).get(product.id)).toBe(later.toISOString());

    // The same day: nothing more, though another lands.
    await landed(product.id);
    await sweepByEye(new Date(later.getTime() + 2 * 60 * 60_000), w);
    expect(woken.filter((x) => x.productId === product.id)).toHaveLength(1);
  });

  it("marks its own wake scheduled and waiting for money, and a money refusal stamps nothing (AFK-1948)", async () => {
    const product = await uxProduct();
    await landed(product.id);
    const wake = vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: false, reason: "money", why: "the last 7 days spent $140, a week at $20 a day" });
    try {
      await sweepByEye(new Date(Date.now() + 60_000));
      const mine = wake.mock.calls.find(([owner]) => owner.id === product.id)!;
      expect(mine[1]).toBe("ux_manager");
      expect(mine[2]).toMatchObject({ attended: false, scheduled: true, waitsForMoney: true });
      expect((await storeByEye.byEyeSweeps()).has(product.id)).toBe(false);
    } finally {
      wake.mockRestore();
    }
  });

  it("stamps nothing where the wake is refused, so the next tick tries again", async () => {
    const product = await uxProduct();
    await landed(product.id);
    await sweepByEye(new Date(Date.now() + 60_000), { wake: async () => ({ ok: false, reason: "already-live" }) });
    expect((await storeByEye.byEyeSweeps()).has(product.id)).toBe(false);
  });

  it("looks at a named target's deliveries, not at landings, where the product names one in by_eye", async () => {
    const product = await uxProduct();
    const repo = await storeProducts.createProductRepo(product.id, "app");
    mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo.localPath });
    writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\nby_eye: stg\n");
    const fresh = (await storeProducts.getProduct(product.id))!;
    expect(await byEyeEnvironment(fresh)).toBe("stg");

    await landed(product.id);
    const later = new Date(Date.now() + 60_000);
    const { w, woken } = sweepWorld();
    await sweepByEye(later, w);
    expect(woken.filter((x) => x.productId === product.id)).toHaveLength(0);

    const d = await storeDeliveries.recordEvaluation({ productId: product.id, target: "stg", version: "v1", changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
    const at = new Date().toISOString();
    await storeDeliveries.updateDelivery(d.id, { state: "delivered", finishedAt: at });
    expect((await byEyeReachedAt([fresh])).get(product.id)).toEqual({ environment: "stg", at });
    await sweepByEye(later, w);
    const mine = woken.filter((x) => x.productId === product.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].task).toContain("this product's stg (its by_eye target)");
  });

  it("has nowhere to look for a product declaring an environment and no by_eye, since none keeps an integration (AFK-10070)", async () => {
    const product = await uxProduct();
    const repo = await storeProducts.createProductRepo(product.id, "app");
    mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo.localPath });
    writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
    const fresh = (await storeProducts.getProduct(product.id))!;
    expect(await byEyeEnvironment(fresh)).toBeNull();
    await landed(product.id);
    expect((await byEyeReachedAt([fresh])).has(product.id)).toBe(false);
    const { w, woken } = sweepWorld();
    await sweepByEye(new Date(Date.now() + 60_000), w);
    expect(woken.filter((x) => x.productId === product.id)).toHaveLength(0);

    const session = await storeSessions.createSession("product", product.id, "UX manager", "ux_manager");
    const tools = byEyeTools(product.id, session.id);
    const run = (name: string, args: Record<string, unknown>) => (tools.find((t) => t.name === name)!.run as (a: unknown) => Promise<string>)(args);
    await expect(run("put_by_eye", { item: "Glare", title: "t", question: "q", bring: [], steps: ["s"] })).rejects.toThrow(
      `${fresh.name} keeps no integration, and its .afk/environment.yaml names no by_eye target, so a by-eye check has nowhere a person can look: name the delivery target its devices reach in by_eye`,
    );
    expect(JSON.parse(await run("read_by_eye", {}))).toMatchObject({ environment: null, reachedAt: null, waiting: [] });
  });
});

describe("the UX manager's by-eye tools", () => {
  it("puts an item once, stamps its set-up and withdraws it", async () => {
    const product = await uxProduct();
    const session = await storeSessions.createSession("product", product.id, "UX manager", "ux_manager");
    const tools = byEyeTools(product.id, session.id);
    const run = (name: string, args: Record<string, unknown>) => (tools.find((t) => t.name === name)!.run as (a: unknown) => Promise<string>)(args);
    const put = JSON.parse(await run("put_by_eye", { item: "Glare", title: "The till in daylight", question: "Can you read it outside?", bring: ["Your phone"], steps: ["Go outside"] }));
    // Put without set_up, the UX manager sets it up (AFK-11897).
    expect(put.put).toMatchObject({ item: "Glare", environment: "integration", outcome: null, setUp: "ux_manager" });
    const own = JSON.parse(await run("put_by_eye", { item: "Locked", title: "A push", question: "Does it arrive?", bring: [], steps: ["Start [FIX-1](https://stg.example/todos/FIX-1)"], set_up: "steps" }));
    expect(own.put).toMatchObject({ setUp: "steps", steps: ["Start [FIX-1](https://stg.example/todos/FIX-1)"] });
    await expect(run("put_by_eye", { item: "Glare", title: "t", question: "q", bring: [], steps: ["s"] })).rejects.toThrow(/already open in the Inbox/);
    const setUp = JSON.parse(await run("by_eye_set_up", { check: put.put.id, note: "The till open on a bill" }));
    expect(setUp.setUp.setUpNote).toBe("The till open on a bill");
    const read = JSON.parse(await run("read_by_eye", {}));
    expect(read.waiting.map((c: { id: string }) => c.id).sort()).toEqual([put.put.id, own.put.id].sort());
    const gone = JSON.parse(await run("withdraw_by_eye", { check: put.put.id, reason: "Off the list" }));
    expect(gone.withdrawn).toMatchObject({ outcome: "withdrawn", note: "Off the list" });
  });
});

describe("a by-eye check's presses", () => {
  it("Set it up stamps the ask and tells the UX manager with the steps", async () => {
    const product = await uxProduct();
    const check = await aCheck(product.id);
    const { w, told } = pressWorld();
    const r = await pressSetUp(check.id, null, w);
    expect(r.ok && r.check.setUpAskedAt).toBeTruthy();
    expect(told).toEqual([expect.objectContaining({ productId: product.id, key: `by_eye_set_up:${check.id}`, type: "by_eye_set_up" })]);
    expect(told[0].task).toContain("1. Open Drawers 2. Press Remove");
  });

  it("Accept settles it seen by eye and tells the UX manager; a second press is refused", async () => {
    const product = await uxProduct();
    const check = await aCheck(product.id);
    const { w, told } = pressWorld();
    const r = await pressAccept(check.id, { id: "p1", name: "Ada" }, w);
    expect(r.ok && r.check.outcome).toBe("accepted");
    expect(told[0]).toMatchObject({ type: "by_eye_accepted" });
    expect(await pressAccept(check.id, null, w)).toMatchObject({ ok: false, status: 409 });
    expect(await pressSetUp(check.id, null, w)).toMatchObject({ ok: false, status: 409 });
  });

  it("Redirect carries the words to the UX manager, and needs some", async () => {
    const product = await uxProduct();
    const check = await aCheck(product.id);
    const { w, told } = pressWorld();
    expect(await pressRedirect(check.id, "  ", null, w)).toMatchObject({ ok: false, status: 400 });
    const r = await pressRedirect(check.id, "There's no confirm step", null, w);
    expect(r.ok && r.check).toMatchObject({ outcome: "redirected", note: "There's no confirm step" });
    expect(told[0].task).toContain(`"There's no confirm step"`);
  });

  it("are refused to a session's token, at the gate and at the route", async () => {
    const product = await uxProduct();
    const check = await aCheck(product.id);
    for (const what of ["set-up", "accept", "redirect"]) {
      expect(runnerReaches("s1", `/api/by-eye/${check.id}/${what}`, "POST")).toBe(false);
      expect(API_ROUTES[`/api/by-eye/[id]/${what}`]?.POST?.need).toBe("steer");
    }
    const req = (what: string) =>
      new Request(`http://afk.test/api/by-eye/${check.id}/${what}`, { method: "POST", headers: { [PERSON_HEADER]: "runner:s1" }, body: JSON.stringify({ words: "x" }) });
    const params = { params: Promise.resolve({ id: check.id }) };
    expect((await setUpRoute(req("set-up"), params)).status).toBe(403);
    expect((await acceptRoute(req("accept"), params)).status).toBe(403);
    expect((await redirectRoute(req("redirect"), params)).status).toBe(403);
    // A person's words past the most afk keeps are refused in words, never cut (AFK-8984).
    const long = await redirectRoute(new Request(`http://afk.test/api/by-eye/${check.id}/redirect`, { method: "POST", headers: { [PERSON_HEADER]: "loopback" }, body: JSON.stringify({ words: "w".repeat(NOTE_MAX + 1) }) }), params);
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe(tooLongWords(NOTE_MAX + 1, NOTE_MAX));
    expect((await storeByEye.getByEyeCheck(check.id))!).toMatchObject({ outcome: null, setUpAskedAt: null });
  });
});

describe("a device check's set-up (AFK-11897)", () => {
  const asked = "2026-11-30T10:00:00.000Z";
  const ux = { setUp: "ux_manager" as const, setUpAskedAt: asked, setUpAt: null };

  it("reads being set up from the press, ready from the stamp, and not set up from the turn's end or the bound", () => {
    const now = new Date(Date.parse(asked) + 60_000);
    expect(setUpStateOf({ setUp: "steps", setUpAskedAt: null, setUpAt: null }, null, now)).toBeNull();
    expect(setUpStateOf({ ...ux, setUpAskedAt: null }, null, now)).toBeNull();
    expect(setUpStateOf(ux, null, now)).toEqual({ state: "being_set_up", at: asked });
    expect(setUpStateOf({ ...ux, setUpAt: "2026-11-30T10:00:40.000Z" }, "2026-11-30T10:05:00.000Z", now)).toEqual({ state: "ready", at: "2026-11-30T10:00:40.000Z" });
    expect(setUpStateOf(ux, "2026-11-30T10:00:50.000Z", now)).toEqual({ state: "not_set_up", at: "2026-11-30T10:00:50.000Z" });
    const late = new Date(Date.parse(asked) + BY_EYE_SET_UP_BOUND_MS);
    expect(setUpStateOf(ux, null, late)).toEqual({ state: "not_set_up", at: late.toISOString() });
    expect(setUpStateOf(ux, null, new Date(late.getTime() - 1))).toMatchObject({ state: "being_set_up" });
    // A turn that ends past the bound leaves the bound's moment where it was.
    expect(setUpStateOf(ux, new Date(late.getTime() + 60_000).toISOString(), new Date(late.getTime() + 120_000))).toEqual({ state: "not_set_up", at: late.toISOString() });
  });

  it("finds the end of the UX manager's turn on the press in its session's events, and none while it runs", async () => {
    const product = await uxProduct();
    const check = await aCheck(product.id);
    const pressed = (await storeByEye.askByEyeSetUp(check.id))!;
    const session = await storeSessions.createSession("product", product.id, "Device check", "ux_manager");
    // A rest before the press's words arrived is not the turn on the press.
    await storeSessions.recordSessionStatus(session.id, "idle");
    expect(await byEyeSetUpNow(pressed)).toMatchObject({ state: "being_set_up" });
    await storeSessions.appendSessionEvent(session.id, "by_eye_set_up", { check: check.id, item: check.item });
    await storeSessions.recordSessionStatus(session.id, "running");
    await storeSessions.appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    await storeSessions.recordSessionStatus(session.id, "compacting");
    expect(await byEyeSetUpNow(pressed)).toMatchObject({ state: "being_set_up" });
    await storeSessions.recordSessionStatus(session.id, "idle");
    const ended = await byEyeSetUpNow(pressed);
    expect(ended?.state).toBe("not_set_up");
    // Past the bound it keeps the turn's end as its moment, so it comes back once.
    const past = new Date(Date.parse(pressed.setUpAskedAt!) + BY_EYE_SET_UP_BOUND_MS + 60_000);
    expect(await byEyeSetUpNow(pressed, past)).toEqual(ended);
    // Stamped in that turn, it was set up whenever the turn ended.
    const stamped = (await storeByEye.markByEyeSetUp(check.id, "Fixture's Plan has six rows"))!;
    expect(await byEyeSetUpNow(stamped)).toEqual({ state: "ready", at: stamped.setUpAt });
    // Pressed again, the earlier turn's end says nothing of this press.
    const again = (await storeByEye.askByEyeSetUp(check.id))!;
    expect(await byEyeSetUpNow(again)).toMatchObject({ state: "being_set_up" });
  });

  it("refuses Set it up, stamping nothing, where the check's steps set it up or the UX manager is off", async () => {
    const product = await uxProduct();
    const own = (await storeByEye.putByEyeCheck({ productId: product.id, item: `Own ${n()}`, title: "t", question: "q", bring: [], steps: ["s"], picture: null, surfaceRef: null, line: null, environment: "integration", setUp: "steps", sessionId: null }))!;
    const { w, told } = pressWorld();
    expect(await pressSetUp(own.id, null, w)).toMatchObject({ ok: false, status: 409 });
    const check = await aCheck(product.id);
    await storeProducts.setProductRole(product.id, "ux_manager", false);
    expect(await pressSetUp(check.id, null, w)).toEqual({ ok: false, status: 409, error: UX_MANAGER_OFF });
    expect(told).toEqual([]);
    expect((await storeByEye.getByEyeCheck(check.id))!.setUpAskedAt).toBeNull();
    expect((await storeByEye.getByEyeCheck(own.id))!.setUpAskedAt).toBeNull();
  });

  it("keeps each of a person's three presses in Audit, naming a device check", async () => {
    const product = await uxProduct();
    const { w } = pressWorld();
    const ada = { id: `p-${n()}`, name: "Ada" };
    const a = await aCheck(product.id);
    const b = await aCheck(product.id);
    await pressSetUp(a.id, ada, w);
    await pressAccept(a.id, ada, w);
    await pressRedirect(b.id, "The confirm reads as a second act", ada, w);
    const whats = (await listDecisions({ productId: product.id })).filter((d) => d.kind === "answer").map((d) => d.what).sort();
    expect(whats).toEqual([
      `accepted device check "Removing a drawer reads as one act"`,
      `asked for device check "Removing a drawer reads as one act" to be set up`,
      `redirected device check "Removing a drawer reads as one act": The confirm reads as a second act`,
    ]);
  });
});

describe("decks", () => {
  it("take no by-eye slide any more", () => {
    expect((ADDABLE_SLIDE_KINDS as readonly string[]).includes("by_eye")).toBe(false);
  });
});
