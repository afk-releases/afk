import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "./live-session";
import { sessionManager } from "./session-manager";
import { roleWakes } from "./role-wakes";
import { ScriptedCli, testSpec } from "./session-manager-testing";
import { createAccount } from "@/lib/store/bound/accounts";
import { createDoc } from "@/lib/store/bound/docs";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, getProduct, recordArchPass, recordOperationsPass, recordSecurityPass, recordUxPass, roleEnabledAt, setProductRole, updateProduct } from "@/lib/store/bound/products";
import { listSessionsFor } from "@/lib/store/bound/sessions";
import { passDue, passTask, passTaskFor, sweepPassSchedules, type PassScheduleWorld } from "./pass-schedule-sweep";
import { FIRST_STANDARD_PASS_TASK, PASS_TASK, rolledUp, SCHEDULED_PASS_TASK } from "./wakes";
import { scheduledPassOf } from "./guardrails/scheduled-pass";
import type { PassKind, RoleWakeResult } from "./domain/sessions";

/**
 * The pass-schedule sweep (AFK-341), against a scripted world: waking a role
 * is a list this suite writes, so nothing here spawns a CLI or touches git.
 * What the wake actually says is `domain.test.ts`'s (`wakePrompt`,
 * `wakeTitle`) and the live-map guard is `session-manager-wakes.test.ts`'s; this is
 * about when a tick decides to call it at all.
 */
function world(commits: Record<string, number | null> = {}, serving: Record<string, string[]> = {}) {
  const woken: { productId: string; pass: PassKind; attended: boolean }[] = [];
  const counted: string[] = [];
  const w: PassScheduleWorld = {
    wakeRole: async (productId, pass, attended) => {
      woken.push({ productId, pass, attended });
      return { ok: true, sessionId: "s1" } satisfies RoleWakeResult;
    },
    commitsSince: async (product) => {
      counted.push(product.id);
      return commits[product.id] ?? 0;
    },
    servingPlaces: async () => serving,
  };
  return { w, woken, counted };
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe("passDue", () => {
  it("is false with no interval set, whatever the staleness", async () => {
    const product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    expect(passDue(product, "architecture", new Date())).toBe(false);
  });

  it("is false when the owning role is off, even with an interval and no prior pass", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    product = (await updateProduct(product.id, { archPassIntervalDays: 7 }))!;
    expect(passDue(product, "architecture", new Date())).toBe(false);
  });

  it("is due on its interval on a product with the product manager on too, whose deck runs no pass (AFK-1906)", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    await setProductRole(product.id, "ux_manager", true);
    await setProductRole(product.id, "product_manager", true);
    product = (await updateProduct(product.id, { archPassIntervalDays: 7, uxPassIntervalDays: 7 }))!;
    expect(passDue(product, "architecture", new Date())).toBe(true);
    expect(passDue(product, "ux", new Date())).toBe(true);
    product = (await recordArchPass(product.id, {}))!;
    product = (await recordUxPass(product.id))!;
    for (const pass of ["architecture", "ux"] as const) {
      const at = Date.parse(pass === "ux" ? product.lastUxPassAt! : product.lastArchPassAt!);
      expect(passDue(product, pass, new Date(at + 6 * DAY_MS))).toBe(false);
      expect(passDue(product, pass, new Date(at + 7 * DAY_MS))).toBe(true);
    }
  });

  it("keeps the security pass on its own schedule beside the product manager, and stamps it apart (AFK-992)", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "security_lead", true);
    await setProductRole(product.id, "product_manager", true);
    product = (await updateProduct(product.id, { securityPassIntervalDays: 7 }))!;
    expect(passDue(product, "security", new Date())).toBe(true);
    product = (await recordSecurityPass(product.id))!;
    expect(product.lastUxPassAt).toBeNull();
    expect(passDue(product, "security", new Date(Date.parse(product.lastSecurityPassAt!) + 6 * DAY_MS))).toBe(false);
    expect(passDue(product, "security", new Date(Date.parse(product.lastSecurityPassAt!) + 7 * DAY_MS))).toBe(true);
    await setProductRole(product.id, "security_lead", false);
    expect(passDue((await getProduct(product.id))!, "security", new Date(Date.parse(product.lastSecurityPassAt!) + 7 * DAY_MS))).toBe(false);
  });

  it("is due at once for a pass that has never run", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "ux_manager", true);
    product = (await updateProduct(product.id, { uxPassIntervalDays: 7 }))!;
    expect(passDue(product, "ux", new Date())).toBe(true);
  });

  it("stays quiet before the interval elapses, and fires once it has", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "ux_manager", true);
    product = (await updateProduct(product.id, { uxPassIntervalDays: 7 }))!;
    product = (await recordUxPass(product.id))!;

    const soon = new Date(Date.parse(product.lastUxPassAt!) + 6 * DAY_MS);
    expect(passDue(product, "ux", soon)).toBe(false);

    const later = new Date(Date.parse(product.lastUxPassAt!) + 7 * DAY_MS);
    expect(passDue(product, "ux", later)).toBe(true);
  });

  it("reads architecture staleness off the product-level timestamp, not the per-repo commit", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    product = (await updateProduct(product.id, { archPassIntervalDays: 3 }))!;
    product = (await recordArchPass(product.id, {}))!;
    expect(product.lastArchPassAt).not.toBeNull();

    const soon = new Date(Date.parse(product.lastArchPassAt!) + DAY_MS);
    expect(passDue(product, "architecture", soon)).toBe(false);
    const later = new Date(Date.parse(product.lastArchPassAt!) + 3 * DAY_MS);
    expect(passDue(product, "architecture", later)).toBe(true);
  });
});

/** The codebase pass's commit count (AFK-2561), beside its days. */
describe("passDue by commits", () => {
  async function stamped(patch: { archPassIntervalDays?: number | null; archPassIntervalCommits?: number | null }) {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    product = (await updateProduct(product.id, patch))!;
    return (await recordArchPass(product.id, {}))!;
  }

  it("is due once the commits reach the count, before its days have passed", async () => {
    const product = await stamped({ archPassIntervalDays: 2, archPassIntervalCommits: 200 });
    const soon = new Date(Date.parse(product.lastArchPassAt!) + DAY_MS);
    expect(passDue(product, "architecture", soon, 199)).toBe(false);
    expect(passDue(product, "architecture", soon, 200)).toBe(true);
    expect(passDue(product, "architecture", soon, 394)).toBe(true);
  });

  it("is not due where neither the days nor the commits are reached", async () => {
    const product = await stamped({ archPassIntervalDays: 2, archPassIntervalCommits: 200 });
    const soon = new Date(Date.parse(product.lastArchPassAt!) + DAY_MS);
    expect(passDue(product, "architecture", soon, 50)).toBe(false);
    // An uncounted or unreadable meter never makes it due.
    expect(passDue(product, "architecture", soon)).toBe(false);
    expect(passDue(product, "architecture", soon, null)).toBe(false);
    // The days still make it due on their own.
    expect(passDue(product, "architecture", new Date(Date.parse(product.lastArchPassAt!) + 2 * DAY_MS), 0)).toBe(true);
  });

  it("schedules by commits alone with no days set, and is due at once when never run", async () => {
    const product = await stamped({ archPassIntervalCommits: 100 });
    const later = new Date(Date.parse(product.lastArchPassAt!) + 30 * DAY_MS);
    expect(passDue(product, "architecture", later, 99)).toBe(false);
    expect(passDue(product, "architecture", later, 100)).toBe(true);

    let fresh = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(fresh.id, "tech_lead", true);
    fresh = (await updateProduct(fresh.id, { archPassIntervalCommits: 100 }))!;
    expect(passDue(fresh, "architecture", new Date())).toBe(true);
  });

  it("keeps the role guard, counts with the product manager on too, and gives no other pass a count", async () => {
    let product = await stamped({ archPassIntervalCommits: 10 });
    await setProductRole(product.id, "product_manager", true);
    product = (await getProduct(product.id))!;
    expect(passDue(product, "architecture", new Date(), 500)).toBe(true);
    await setProductRole(product.id, "tech_lead", false);
    expect(passDue((await getProduct(product.id))!, "architecture", new Date(), 500)).toBe(false);

    await setProductRole(product.id, "ux_manager", true);
    product = (await recordUxPass(product.id))!;
    expect(passDue(product, "ux", new Date(), 500)).toBe(false);
  });

  it("takes a whole count of at least 1, and null turns it off", async () => {
    const product = await createProduct(`Pass ${Math.random()}`);
    async function refusal(count: number): Promise<string | null> {
      try {
        await updateProduct(product.id, { archPassIntervalCommits: count });
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    }
    expect(await refusal(0)).toMatch(/commit count/);
    expect(await refusal(1.5)).toMatch(/commit count/);
    expect((await updateProduct(product.id, { archPassIntervalCommits: 200 }))!.archPassIntervalCommits).toBe(200);
    // Another field's write leaves it alone.
    expect((await updateProduct(product.id, { archPassIntervalDays: 2 }))!.archPassIntervalCommits).toBe(200);
    expect((await updateProduct(product.id, { archPassIntervalCommits: null }))!.archPassIntervalCommits).toBeNull();
  });
});

/**
 * Every test here shares one store with every other suite in the run (as
 * `work-review-sweep.test.ts`'s own comment notes) — a sweep that reads
 * every product will see their leavings too, so each test filters the woken
 * list down to the product it made rather than asserting on the whole thing.
 */
/** The operations pass (AFK-2878, P6 of AFK-2852's plan): due only on the places the accepted Ops policy serves. */
describe("passDue for the operations pass", () => {
  async function opsProduct() {
    const product = await createProduct(`Ops ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    return (await getProduct(product.id))!;
  }

  it("gives every product 28 days, and is never due with no serving place: `serves: none` and no `serves:` line read alike", async () => {
    const product = await opsProduct();
    expect(product.operationsPassIntervalDays).toBe(28);
    expect(product.lastOperationsPassAt).toBeNull();
    expect(product.lastOperationsPassPlaces).toEqual([]);
    // `servingPlaces` hands back [] for both, and for a policy not accepted.
    expect(passDue(product, "operations", new Date(), undefined, undefined, [])).toBe(false);
    expect(passDue(product, "operations", new Date(Date.now() + 365 * DAY_MS))).toBe(false);
  });

  it("is due at once the first time a policy names a serving place, and never with the ops manager off", async () => {
    const product = await opsProduct();
    expect(passDue(product, "operations", new Date(), undefined, undefined, ["prd"])).toBe(true);
    await setProductRole(product.id, "ops_manager", false);
    expect(passDue((await getProduct(product.id))!, "operations", new Date(), undefined, undefined, ["prd"])).toBe(false);
  });

  it("is due on its interval after a pass, and at once when the policy names a place that pass didn't judge", async () => {
    let product = (await recordOperationsPass((await opsProduct()).id, ["stg-web"]))!;
    expect(product.lastOperationsPassPlaces).toEqual(["stg-web"]);
    const at = (days: number) => new Date(Date.parse(product.lastOperationsPassAt!) + days * DAY_MS);
    expect(passDue(product, "operations", at(27), undefined, undefined, ["stg-web"])).toBe(false);
    expect(passDue(product, "operations", at(28), undefined, undefined, ["stg-web"])).toBe(true);
    // A new serving place makes it due the next day, long before its interval.
    expect(passDue(product, "operations", at(1), undefined, undefined, ["stg-web", "prd"])).toBe(true);
    // A place the policy stopped serving makes nothing due.
    expect(passDue(product, "operations", at(1), undefined, undefined, [])).toBe(false);
    // Another interval moves the schedule; none leaves only a new place to make it due.
    product = (await updateProduct(product.id, { operationsPassIntervalDays: 7 }))!;
    expect(passDue(product, "operations", at(7), undefined, undefined, ["stg-web"])).toBe(true);
    product = (await updateProduct(product.id, { operationsPassIntervalDays: null }))!;
    expect(passDue(product, "operations", at(365), undefined, undefined, ["stg-web"])).toBe(false);
    expect(passDue(product, "operations", at(1), undefined, undefined, ["prd"])).toBe(true);
  });
});

describe("passTask (AFK-1906)", () => {
  it("wakes an unattended architecture or UX pass as a scheduled pass, and everything else with its bare task", () => {
    expect(passTask("architecture", false)).toBe(SCHEDULED_PASS_TASK.architecture);
    expect(passTask("ux", false)).toBe(SCHEDULED_PASS_TASK.ux);
    expect(passTask("security", false)).toBe(PASS_TASK.security);
    expect(passTask("operations", false)).toBe(PASS_TASK.operations);
    expect(passTask("architecture", true)).toBe(PASS_TASK.architecture);
    expect(passTask("ux", true)).toBe(PASS_TASK.ux);
  });
});

describe("sweepPassSchedules", () => {
  function forProduct<T extends { productId: string }>(woken: T[], id: string): T[] {
    return woken.filter((w) => w.productId === id);
  }

  it("wakes only the due pass on the role it belongs to, unattended", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    product = (await updateProduct(product.id, { archPassIntervalDays: 1 }))!;
    const { w, woken } = world();

    await sweepPassSchedules(new Date(), w);

    expect(forProduct(woken, product.id)).toEqual([
      { productId: product.id, pass: "architecture", attended: false },
    ]);
  });

  it("holds a first pass until its role's switch-on time, then wakes it (AFK-2864)", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "security_lead", true);
    product = (await updateProduct(product.id, { securityPassIntervalDays: 7 }))!;
    const enabledAt = (await roleEnabledAt(product.id, "security_lead"))!;
    const at = (ms: number) => new Date(Date.parse(enabledAt) + ms);
    expect(passDue(product, "security", at(-1), undefined, enabledAt)).toBe(false);
    expect(passDue(product, "security", at(0), undefined, enabledAt)).toBe(true);
    const { w, woken } = world();
    await sweepPassSchedules(at(-1), w);
    expect(forProduct(woken, product.id)).toEqual([]);
    await sweepPassSchedules(at(0), w);
    expect(forProduct(woken, product.id)).toEqual([{ productId: product.id, pass: "security", attended: false }]);
  });

  it("wakes the ops manager for the operations pass only on the serving places it reads (AFK-2878)", async () => {
    const product = await createProduct(`Ops ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const quiet = world();
    await sweepPassSchedules(new Date(), quiet.w);
    expect(forProduct(quiet.woken, product.id)).toEqual([]);
    const serving = world({}, { [product.id]: ["prd"] });
    await sweepPassSchedules(new Date(), serving.w);
    expect(forProduct(serving.woken, product.id)).toEqual([{ productId: product.id, pass: "operations", attended: false }]);
  });

  it("reads a throwing policy read as no serving places, and carries on", async () => {
    let product = await createProduct(`Ops ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    await setProductRole(product.id, "ux_manager", true);
    product = (await updateProduct(product.id, { uxPassIntervalDays: 1 }))!;
    const { w, woken } = world();
    w.servingPlaces = async () => {
      throw new Error("store away");
    };
    const said: string[] = [];
    await sweepPassSchedules(new Date(), w, (msg) => said.push(msg));
    expect(forProduct(woken, product.id)).toEqual([{ productId: product.id, pass: "ux", attended: false }]);
    expect(said).toContain("operations pass: serving places unread, so none is due this tick: store away");
  });

  it("wakes nothing for a product with no schedule set", async () => {
    const product = await createProduct(`Pass ${Math.random()}`);
    const { w, woken } = world();
    await sweepPassSchedules(new Date(), w);
    expect(forProduct(woken, product.id)).toEqual([]);
  });

  it("wakes both passes when both are due", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    await setProductRole(product.id, "ux_manager", true);
    product = (await updateProduct(product.id, { archPassIntervalDays: 1, uxPassIntervalDays: 1 }))!;
    const { w, woken } = world();

    await sweepPassSchedules(new Date(), w);

    const mine = forProduct(woken, product.id);
    expect(mine.map((x) => x.pass).sort()).toEqual(["architecture", "ux"]);
  });

  it("wakes the codebase pass by commits before its days, reading the meter only where it could decide (AFK-2561)", async () => {
    let due = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(due.id, "tech_lead", true);
    due = (await updateProduct(due.id, { archPassIntervalDays: 2, archPassIntervalCommits: 200 }))!;
    await recordArchPass(due.id, {});
    let quiet = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(quiet.id, "tech_lead", true);
    quiet = (await updateProduct(quiet.id, { archPassIntervalDays: 2, archPassIntervalCommits: 200 }))!;
    await recordArchPass(quiet.id, {});
    // Days only: commits can't decide, so its meter is never read.
    let daysOnly = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(daysOnly.id, "tech_lead", true);
    daysOnly = (await updateProduct(daysOnly.id, { archPassIntervalDays: 2 }))!;
    await recordArchPass(daysOnly.id, {});
    const { w, woken, counted } = world({ [due.id]: 250, [quiet.id]: 120, [daysOnly.id]: 999 });

    await sweepPassSchedules(new Date(), w);

    expect(forProduct(woken, due.id)).toEqual([{ productId: due.id, pass: "architecture", attended: false }]);
    expect(forProduct(woken, quiet.id)).toEqual([]);
    expect(forProduct(woken, daysOnly.id)).toEqual([]);
    expect(counted.filter((id) => id === due.id)).toHaveLength(1);
    expect(counted).not.toContain(daysOnly.id);
  });

  it("treats a meter that throws as unread, and carries on", async () => {
    let product = await createProduct(`Pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    product = (await updateProduct(product.id, { archPassIntervalCommits: 10 }))!;
    await recordArchPass(product.id, {});
    const { w, woken } = world();
    w.commitsSince = async () => { throw new Error("git gone"); };
    await sweepPassSchedules(new Date(), w);
    expect(forProduct(woken, product.id)).toEqual([]);
  });
});

describe("the schedule's own wake (AFK-1948)", () => {
  it("waits while the cell is paused and while money is tight", async () => {
    const product = await createProduct(`Money pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    await updateProduct(product.id, { archPassIntervalDays: 1 });
    const wake = vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: false, reason: "money", why: "the last 7 days spent $140, a week at $20 a day" });
    try {
      await sweepPassSchedules(new Date());
      const mine = wake.mock.calls.find(([owner]) => owner.id === product.id)!;
      expect(mine[2]).toMatchObject({ attended: false, scheduled: true, waitsForMoney: true });
    } finally {
      wake.mockRestore();
    }
  });
});

describe("the schedule's wake on a wholly held pool (AFK-3440)", () => {
  const realFactory = sessionManager.liveSession;
  const realWake = roleWakes.wakeRole.bind(roleWakes);
  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.restoreAllMocks();
  });

  /** A product with a due codebase pass whose own pool is one subscription at its weekly limit, woken through the real `wakeRole` alone. */
  async function duePassOnHeldPool() {
    const product = await createProduct(`Held pass ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    await updateProduct(product.id, { archPassIntervalDays: 1 });
    const held = await createAccount(`Held ${Math.random()}`, `/tokens/held-${Math.random()}`);
    await recordLimitReading({ accountId: held.id, window: "seven_day", resetsAt: new Date(Date.now() + 2 * DAY_MS).toISOString(), utilization: 1 });
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }]);
    sessionManager.liveSession = (id) => new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
    // Every other product this file left due is refused, so only this one's wake is real.
    vi.spyOn(roleWakes, "wakeRole").mockImplementation(async (owner, job, opts) =>
      owner.id === product.id ? await realWake(owner, job, opts) : { ok: false, reason: "paused" },
    );
    return { product, held };
  }

  it("wakes nothing and mints no session or ref while every account is held", async () => {
    const { product } = await duePassOnHeldPool();
    await sweepPassSchedules(new Date());
    await sweepPassSchedules(new Date());
    expect(await listSessionsFor("product", product.id)).toEqual([]);
  });

  it("wakes the pass as before once one account is free", async () => {
    const { product, held } = await duePassOnHeldPool();
    const free = await createAccount(`Free ${Math.random()}`, `/tokens/free-${Math.random()}`);
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }, { accountId: free.id }]);
    await sweepPassSchedules(new Date());
    const sessions = await listSessionsFor("product", product.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].job).toBe("tech_lead");
  });
});

describe("a new tech lead's first standard (AFK-3330)", () => {
  it("drafts a Verification standard at the codebase pass while the product has none, and runs the plain pass once it has one", async () => {
    const product = await createProduct(`First standard ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    await updateProduct(product.id, { archPassIntervalDays: 1 });
    const wake = vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: false, reason: "paused" });
    const taskOf = () => wake.mock.calls.filter(([owner]) => owner.id === product.id).at(-1)![2].task;
    try {
      await sweepPassSchedules(new Date());
      expect(taskOf()).toBe(rolledUp(FIRST_STANDARD_PASS_TASK.scheduled));
      expect(scheduledPassOf(taskOf())).toBe("architecture");
      expect(await passTaskFor(product.id, "architecture", true)).toBe(FIRST_STANDARD_PASS_TASK.attended);
      expect(await passTaskFor(product.id, "ux", false)).toBe(rolledUp(SCHEDULED_PASS_TASK.ux));
      await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "# Verification standard\n");
      await sweepPassSchedules(new Date());
      expect(taskOf()).toBe(rolledUp(SCHEDULED_PASS_TASK.architecture));
      expect(await passTaskFor(product.id, "architecture", true)).toBe(PASS_TASK.architecture);
    } finally {
      wake.mockRestore();
    }
  });

  it("drafts none on a product afk doesn't manage, where nothing lands and no Verify runs (AFK-2659)", async () => {
    const product = await createProduct(`Unmanaged ${Math.random()}`, { managed: false });
    expect(await passTaskFor(product.id, "architecture", true)).toBe(PASS_TASK.architecture);
    expect(await passTaskFor(product.id, "architecture", false)).toBe(rolledUp(SCHEDULED_PASS_TASK.architecture));
    // The security pass is unchanged: it still drafts the narrow Security standard where there is none.
    expect(await passTaskFor(product.id, "security", true)).toBe(PASS_TASK.security);
  });
});
