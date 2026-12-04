/**
 * A product role whose start throws (AFK-12149): its starts counted, its
 * clocks' and sweeps' wakes held while the backoff runs, its Admins told,
 * and the Dos parked on it told so.
 *
 * One of the session manager's test files. The scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeKey } from "./ask-paste";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { filerReach } from "./filer-reach";
import { heldAnswers } from "./held-answers";
import { addressOf } from "./inbox-address";
import { LiveSession } from "./live-session";
import { platformText } from "./platform-text";
import { reachRun } from "./reach-run";
import { resetRoleStartsForTests, roleStarts } from "./role-start-failures";
import { roleStartAlerts } from "./role-start-alerts";
import { roleStartWatchClock, roleSwitched } from "./role-start-watch";
import { roleWakes } from "./role-wakes";
import { sessionManager } from "./session-manager";
import { createDoc } from "./store/bound/docs";
import { holdQuestion } from "./store/bound/deferred-questions";
import { createProduct, getProduct, getTodo, setProductRole, setTodoWait } from "./store/bound/products";
import { listWorkToReview } from "./store/bound/reviews";
import { HELD_FINDING_CLOSERS } from "./filing-floor";
import { createSession, getSession, listSessionsFor } from "./store/bound/sessions";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { initMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";
import { reviewFinishedWork } from "./work-review-sweep";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

/** The error AFK-12132's starts ended in, with fixture values: its parser quoted the credential after `: `. */
const THROWN = "Nested mappings are not allowed in compact mappings at line 1, column 13: apiVersion: v1 kind: Config users: - name: fixture user: token: fixture-token";
const TASK = platformText("Use the afk:design skill.");

let n = 0;
let spawned: ScriptedCli[];
/** Whether the role's start throws, as its spec does while its credential can't be read. */
let throws: boolean;
const realFactory = sessionManager.liveSession;

beforeEach(() => {
  spawned = [];
  throws = true;
  resetRoleStartsForTests();
  sessionManager.liveSession = (id) => {
    const cli = new ScriptedCli();
    spawned.push(cli);
    return new LiveSession(
      id,
      async () => {
        // It throws once the role has been handed what was held for it, as the gateway's orders do after dispatch begins.
        if (throws) await new Promise((r) => setTimeout(r, 400)).then(() => { throw new Error(THROWN); });
        return testSpec();
      },
      {
        query: (params) => {
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      },
    );
  };
});

afterEach(() => {
  sessionManager.liveSession = realFactory;
});

async function opsProduct() {
  const product = await createProduct(`A failing role ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  await setProductRole(product.id, "ops_manager", true);
  return product;
}

const owner = (productId: string) => ({ altitude: "product" as const, id: productId });
const opsSessions = async (productId: string) => (await listSessionsFor("product", productId)).filter((s) => s.job === "ops_manager");
const failures = (productId: string) => roleStarts(productId, "ops_manager")?.failures ?? 0;

/** A start of the role that a person's Run now makes, which the backoff never holds: it fails, and counts. */
async function runNowFails(productId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const before = failures(productId);
    const r = await roleWakes.wakeRole(owner(productId), "ops_manager", { label: "Run now", task: TASK, attended: true });
    expect(r.ok).toBe(true);
    expect(await until(() => failures(productId) === before + 1)).toBe(true);
  }
}

describe("a role whose start throws", () => {
  it("counts each failed start, and holds the clock's next wake with words of its own, starting nothing", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    expect(spawned).toHaveLength(1);
    const held = await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Alert", task: TASK, attended: false });
    expect(held).toEqual({
      ok: false,
      reason: "held",
      why: expect.stringMatching(/^the ops manager failed its last start before the first turn, so it is not started again before \d\d:\d\d UTC$/),
      backAt: expect.any(String),
    });
    expect(Date.parse((held as { backAt: string }).backAt) - Date.now()).toBeGreaterThan(50_000);
    expect(spawned).toHaveLength(1);
    expect(await opsSessions(product.id)).toHaveLength(1);
  });

  it("holds the words of a stored hold and a verdict's ask, told through the door, starting nothing and putting them back", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    for (const label of ["Owed when AFK-1 lands", "Verdict on hub-bundle at abc1234"]) {
      let untold = 0;
      const r = await roleWakes.tell(
        { roleOf: { productId: product.id, job: "ops_manager" } },
        async () => ({ message: TASK, event: { type: "role_wake", payload: { label } } }),
        { ifAway: "wake", wake: { label, attended: false }, untell: async () => { untold++; } },
      );
      expect(r).toEqual({ refused: "held" });
      expect(untold).toBe(1);
    }
    expect(spawned).toHaveLength(1);
  });

  it("holds the work review's revive of a group whose role always throws, and keeps the group due", async () => {
    const product = await opsProduct();
    const filer = await createSession("product", product.id, "Ops", "ops_manager");
    await createDoc({ sessionId: filer.id, plan: true }, "The plan", "what it set out to do");
    for (const title of ["One", "Two"]) {
      const t = await createTodo(product.id, title, { creator: "agent", sessionId: filer.id });
      await setTodoState(BY_PLATFORM, t.id, "closed");
    }
    await new Promise((r) => setTimeout(r, 2));
    const notStarted: string[] = [];
    const tick = () =>
      reviewFinishedWork({
        reviewWork: async (g, onNotStarted) =>
          g.sessionId === filer.id ? await filerReach.reviewWork(g, async (why) => { notStarted.push(why); await onNotStarted(why); }) : true,
        notifyProductManager: () => {},
      });
    // The first tick starts a fresh session of the role, which fails: the group comes back.
    await tick();
    expect(await until(() => failures(product.id) === 1 && notStarted.length === 1)).toBe(true);
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map((g) => g.sessionId)).toContain(filer.id);
    // The next ticks start nothing while the backoff runs, and keep the group due.
    for (let i = 0; i < 2; i++) await tick();
    expect(spawned).toHaveLength(1);
    expect(notStarted.slice(1)).toEqual([expect.stringMatching(/^the ops manager failed its last start/), expect.stringMatching(/^the ops manager failed its last start/)]);
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map((g) => g.sessionId)).toContain(filer.id);
  });

  it("lets a Do's routed questions start the role while the backoff runs, and counts that start", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    const todo = await createTodo(product.id, "Something only ops can bring", BY_HUMAN);
    const asker = await createSession("todo", todo.id, "Do", "do");
    const r = await reachRun.reach(
      { roleOf: { productId: product.id, job: "ops_manager" } },
      async () => [{ message: TASK, event: { type: "role_wake", payload: { label: "Questions" } } }],
      { ifLive: "tell", standIn: "warmOrFresh", byHand: "revive", needs: "handle", route: { askerId: asker.id }, title: "Questions from FIX-1" },
    );
    expect("woke" in r).toBe(true);
    expect(await until(() => failures(product.id) === 2)).toBe(true);
    expect(spawned).toHaveLength(2);
  });

  it("clears the count when a start reaches its first turn, so the next clock wake starts at once", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    throws = false;
    const r = await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Run now", task: TASK, attended: true });
    expect(r.ok).toBe(true);
    expect(await until(() => roleStarts(product.id, "ops_manager") === null)).toBe(true);
  });

  it("counts nothing for a start that failed on an OpenBao outage, which is tried again once OpenBao is back", async () => {
    const product = await opsProduct();
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => { throw new Error("OpenBao at http://127.0.0.1:8200 is unreachable. Its unsealer unseals it within ten seconds."); }, { query: cli.fn });
    };
    const r = await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Run now", task: TASK, attended: true });
    if (!r.ok || !r.sessionId) throw new Error("not woken");
    expect(await until(async () => (await getSession(r.sessionId!))?.status === "error")).toBe(true);
    await new Promise((res) => setTimeout(res, 20));
    expect(roleStarts(product.id, "ops_manager")).toBeNull();
    roleWakes.forgetOpenBaoWaitsForTests();
  });
});

describe("a person's fix", () => {
  it("clears the backoff when a key reaching the role is pasted into an ask, so the next clock wake tries at once", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    expect(await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Alert", task: TASK, attended: false })).toMatchObject({ reason: "held" });
    const dir = mkdtempSync(path.join(tmpdir(), "role-starts-"));
    await storeKey((await getProduct(product.id))!, { name: "KUBECONFIG", scope: "product", jobs: ["ops_manager"] }, "apiVersion: v1\nkind: Config\n", { dir });
    throws = false;
    const r = await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Alert", task: TASK, attended: false });
    expect(r.ok).toBe(true);
    expect(spawned).toHaveLength(2);
  });

  it("clears the backoff when the role is switched on, and takes the alert down when it is switched off", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 3);
    expect(await roleStartAlerts([(await getProduct(product.id))!])).toHaveLength(1);
    await roleSwitched(product.id, "ops_manager", true);
    // The alert stays until a start comes up: switching on fixes nothing by itself.
    expect(await roleStartAlerts([(await getProduct(product.id))!])).toHaveLength(1);
    expect(await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Alert", task: TASK, attended: false })).toMatchObject({ ok: true });
    // Switched off by any path: the look shows no alert at once, and the leader's tick takes it down.
    await setProductRole(product.id, "ops_manager", false);
    expect(roleStartAlerts([(await getProduct(product.id))!])).toEqual([]);
    expect(roleStarts(product.id, "ops_manager")).not.toBeNull();
    await roleStartWatchClock.tick(new Date());
    expect(roleStarts(product.id, "ops_manager")).toBeNull();
  });
});

describe("the alert to the product's Admins", () => {
  it("goes up at the third failure in a row, its pushed words naming the role, the product and the count alone", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 2);
    expect(await roleStartAlerts([product])).toEqual([]);
    await runNowFails(product.id, 1);
    const [alert] = await roleStartAlerts([(await getProduct(product.id))!]);
    const last = (await opsSessions(product.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    expect(alert).toMatchObject({
      key: `alert:role-start:${product.id}:ops_manager`,
      kind: "alert",
      product: { id: product.id, name: product.name },
      from: { lead: "afk", trail: null },
      subject: `The ops manager on ${product.name} can't start`,
      snippet: "Three starts in a row failed.",
    });
    // The product's Admins, whom the Inbox pushes once, as any new item.
    expect(addressOf(alert, {})).toEqual({ kind: "admins", scope: { kind: "product", id: product.id } });
    // What leaves afk in a push carries no part of the error, nor the credential it quoted.
    for (const pushed of [alert.title, alert.subject, alert.snippet, alert.from.lead]) {
      expect(pushed).not.toMatch(/Nested|apiVersion|fixture-token/);
    }
    const body = alert.alert?.body ?? [];
    expect(body).toContain("Nested mappings are not allowed in compact mappings at line 1, column 13");
    expect(body.join("\n")).not.toMatch(/apiVersion|fixture-token/);
    expect(body).toContain(`The whole error is on ${last.ref}.`);
  });

  it("rewrites the line of a Do parked on the role when it goes up, writes it on a park made while it stands, and puts each back when the role comes up", async () => {
    const product = await opsProduct();
    const park = async (title: string) => {
      const todo = await createTodo(product.id, title, BY_HUMAN);
      const asker = await createSession("todo", todo.id, "Do", "do");
      await holdQuestion({ productId: product.id, todoId: todo.id, sessionId: asker.id, question: `Will you bring ${title}?`, header: title, options: [{ label: "Yes" }, { label: "No" }], heldFor: "ops_manager" });
      return { todo, asker };
    };
    const early = await park("Early");
    await setTodoWait(BY_PLATFORM, early.todo.id, { on: { kind: "role", role: "ops manager" }, why: "the ops manager's answer to: Early" });
    await runNowFails(product.id, 3);
    expect(await until(async () => (await getTodo(early.todo.id))?.restWhy?.startsWith("the ops manager can't start") ?? false)).toBe(true);
    expect((await getTodo(early.todo.id))!.restWhy).toBe(`the ops manager can't start, and ${product.name}'s Admins are told; its answer to: Early`);

    const late = await park("Late");
    expect(await heldAnswers.parkOnHeld(late.asker.id, late.todo.id)).toBe(true);
    expect((await getTodo(late.todo.id))!.restWhy).toBe(`the ops manager can't start, and ${product.name}'s Admins are told; its answer to: Late`);

    // The look reads none of the board: the leader's tick reads what waits on the role into its record.
    await roleStartWatchClock.tick(new Date());
    const [alert] = await roleStartAlerts([(await getProduct(product.id))!]);
    const waiting = (alert.alert?.body ?? []).find((l) => l.startsWith("Dos waiting on an answer: "));
    expect(waiting?.split(": ")[1].replace(/\.$/, "").split(", ").sort()).toEqual([early.todo.ref, late.todo.ref].sort());

    throws = false;
    await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Run now", task: TASK, attended: true });
    expect(await until(async () => (await getTodo(early.todo.id))?.restWhy === "the ops manager's answer to: Early")).toBe(true);
    expect(await until(async () => (await getTodo(late.todo.id))?.restWhy === "the ops manager's answer to: Late")).toBe(true);
  });
});

describe("a wake the backoff kept (rule 2.17)", () => {
  /** Every timer a kept wake sets, fired by hand rather than waited for. */
  function keptTimers() {
    const timers: { fire: () => void; ms: number; cancelled: boolean }[] = [];
    const real = roleWakes.poolWakeTimer;
    roleWakes.poolWakeTimer = (fire, ms) => {
      const timer = { fire, ms, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    };
    return {
      waiting: () => timers.filter((t) => !t.cancelled),
      fireAll: () => {
        const due = timers.filter((t) => !t.cancelled);
        for (const t of due) t.cancelled = true;
        for (const t of due) t.fire();
      },
      restore: () => { roleWakes.poolWakeTimer = real; },
    };
  }

  const keptWake = (productId: string) =>
    roleWakes.wakeRole(owner(productId), "ops_manager", { label: "Ceiling", task: TASK, attended: false, untilPoolBack: "ceiling" });

  it("is kept, and its second try refused again while the backoff runs is kept again, starting nothing", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    const timers = keptTimers();
    try {
      expect(await keptWake(product.id)).toMatchObject({ reason: "held" });
      expect(timers.waiting()).toHaveLength(1);
      expect(timers.waiting()[0].ms).toBeGreaterThanOrEqual(60_000);
      timers.fireAll();
      expect(await until(() => timers.waiting().length === 1)).toBe(true);
      expect(spawned).toHaveLength(1);
    } finally {
      timers.restore();
    }
  });

  it("is heard on its second try once the backoff is cleared and the role starts", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    const timers = keptTimers();
    try {
      await keptWake(product.id);
      await roleSwitched(product.id, "ops_manager", true);
      throws = false;
      timers.fireAll();
      expect(await until(() => spawned.length === 2 && spawned[1].prompts.length > 0)).toBe(true);
      expect(spawned[1].prompts[0].startsWith(TASK)).toBe(true);
      expect(await until(() => roleStarts(product.id, "ops_manager") === null)).toBe(true);
      expect(timers.waiting()).toHaveLength(0);
    } finally {
      timers.restore();
    }
  });

  it("counts its second try's start that fails again, and keeps nothing more", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    const timers = keptTimers();
    try {
      await keptWake(product.id);
      await roleSwitched(product.id, "ops_manager", true);
      timers.fireAll();
      expect(await until(() => failures(product.id) === 1 && spawned.length === 2)).toBe(true);
      expect(await keptWake(product.id)).toMatchObject({ reason: "held" });
    } finally {
      timers.restore();
    }
  });

  it("loses the kept wake to a restart before it runs, while the count the leader kept still holds the next", async () => {
    const product = await opsProduct();
    await runNowFails(product.id, 1);
    const timers = keptTimers();
    try {
      await keptWake(product.id);
      expect(timers.waiting()).toHaveLength(1);
      await roleStartWatchClock.tick(new Date());
      // A restart: the kept wake's timer and the count in memory are gone, until the store gives the count back.
      timers.waiting()[0].cancelled = true;
      resetRoleStartsForTests();
      expect(await roleWakes.wakeRole(owner(product.id), "ops_manager", { label: "Alert", task: TASK, attended: false })).toMatchObject({ reason: "held" });
      expect(spawned).toHaveLength(1);
    } finally {
      timers.restore();
    }
  });
});
