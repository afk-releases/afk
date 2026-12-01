import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferQuestion, holdQuestion, questionsOutFor, withdrawDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { recordStaleAsks } from "@/lib/store/bound/delivery-lead";
import { createProduct, createProductRepo, getTodo, listOpenOnActivity, parkAgesFor, setProductRole, setTodoOnActivity, setTodoRest, setTodoWait } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type Todo, type TodoWait, BY_PLATFORM } from "@/lib/domain/todos";
import { impossibleWait, impossibleWaits } from "./park-stuck";
import { readHealth } from "./health-wait";
import type { ParkFacts } from "./park-stuck-types";
import { parkSweep, type ParkWorld } from "./park-sweep";
import { PARK_STALE_MS } from "./rest";
import { restRevivalMessage, waitCarriesOutcome } from "./wakes";
import { waitKind, type TodoWaitKind } from "./wait-kinds";
import { conditionWorld } from "./condition-world.fixture";
import { bareRepoPath } from "./git-remote";

// afk's main, a stand-in for the git read (AFK-11130): the commits on it as main was read, answered only for afk's own bare copy.
const afkMain = vi.hoisted(() => ({ slug: "", commits: new Set<string>() }));
vi.mock("./install-decider", async (actual) => ({
  ...(await actual<typeof import("./install-decider")>()),
  readAfkMain: async (copy: { bare: string }) =>
    copy.bare === bareRepoPath(afkMain.slug, "afk") ? { bare: copy.bare, tip: [...afkMain.commits].join(" ") } : null,
  onAfkMain: async (main: { tip: string }, sha: string) =>
    main.tip.split(" ").includes(sha) ? { on: true, sha } : { on: false, resolved: false },
}));

/**
 * A parked Do's wait that nothing can meet any more (AFK-1924): judged from
 * what is read of the board, met by the park sweep with why so its Do is
 * revived to hear it, and how long a run of rests has stood.
 */

const facts = (over: Partial<ParkFacts> = {}): ParkFacts => ({
  live: false,
  out: { heldFor: [], untold: 0 },
  restSince: null,
  waitSetAt: null,
  deliveryGone: null,
  healthNever: null,
  originGone: null,
  installNever: null,
  rolesOn: [],
  guardrailOwed: false,
  ...over,
});
const waiting = (wait: TodoWait) => ({ waitOn: wait, waitMetAt: null });

describe("impossibleWait", () => {
  it("finds a card or sitting wait with every question withdrawn, but not while one is out, an answer is owed, or a landing is held", () => {
    for (const kind of ["card", "sitting"] as const) {
      expect(impossibleWait(waiting({ kind }), facts())).toMatch(/every question it waited on has been withdrawn/);
      expect(impossibleWait(waiting({ kind }), facts({ out: { heldFor: [null], untold: 0 } }))).toBeNull();
      expect(impossibleWait(waiting({ kind }), facts({ out: { heldFor: [], untold: 1 } }))).toBeNull();
      expect(impossibleWait(waiting({ kind }), facts({ guardrailOwed: true }))).toBeNull();
    }
  });

  it("finds a role wait whose questions are withdrawn, or held for a role that is off", () => {
    const role: TodoWait = { kind: "role", role: "ops manager" };
    expect(impossibleWait(waiting(role), facts())).toMatch(/withdrawn/);
    expect(impossibleWait(waiting(role), facts({ out: { heldFor: ["ops_manager"], untold: 0 }, rolesOn: ["ops_manager"] }))).toBeNull();
    expect(impossibleWait(waiting(role), facts({ out: { heldFor: ["ops_manager"], untold: 0 }, rolesOn: [] }))).toBe(
      "the ops manager is off on this product, and nothing held for a role that is off is offered to it again",
    );
    expect(impossibleWait(waiting(role), facts({ out: { heldFor: ["ops_manager"], untold: 1 }, rolesOn: [] }))).toBeNull();
  });

  /* AFK-2383: a batch that sat with another product's role waits on that
     product's role, whatever is on on the Do's own. */
  it("judges a role held on another product by that product's roles", () => {
    const role: TodoWait = { kind: "role", role: "ops manager" };
    const out = { heldFor: ["ops_manager"], heldOn: ["elsewhere"], untold: 0 };
    expect(impossibleWait(waiting(role), facts({ out, rolesOn: [], rolesOnElsewhere: new Map([["elsewhere", ["ops_manager"]]]) }))).toBeNull();
    expect(impossibleWait(waiting(role), facts({ out, rolesOn: ["ops_manager"], rolesOnElsewhere: new Map([["elsewhere", []]]) }))).toBe(
      "the ops manager is off on the product it was asked of, and nothing held for a role that is off is offered to it again",
    );
  });

  it("finds an origin wait whose questions are withdrawn, and a delivery wait read as gone", () => {
    const origin: TodoWait = { kind: "origin", sessionId: "s", name: "AFK-9" };
    expect(impossibleWait(waiting(origin), facts())).toMatch(/withdrawn/);
    expect(impossibleWait(waiting(origin), facts({ out: { heldFor: ["origin"], untold: 0 } }))).toBeNull();
    expect(impossibleWait(waiting(origin), facts({ out: { heldFor: ["origin"], untold: 0 }, originGone: "it has no conversation to resume" }))).toBe(
      "AFK-9, whom its questions are held for, can no longer answer them: it has no conversation to resume",
    );
    expect(impossibleWait(waiting(origin), facts({ out: { heldFor: ["origin"], untold: 1 }, originGone: "it has no conversation to resume" }))).toBeNull();
    const delivery: TodoWait = { kind: "delivery", target: "hub", repo: "afk", commit: "a".repeat(40) };
    expect(impossibleWait(waiting(delivery), facts({ deliveryGone: "gone from main" }))).toBe("gone from main");
    expect(impossibleWait(waiting(delivery), facts())).toBeNull();
  });

  it("finds a health wait whose URL answers without a commit (AFK-2733)", () => {
    const health: TodoWait = { kind: "health", url: "http://tier.example/api/version", commit: "abc1234" };
    expect(impossibleWait(waiting(health), facts({ healthNever: "no commit" }))).toBe("no commit");
    expect(impossibleWait(waiting(health), facts())).toBeNull();
  });

  it("finds an install wait on a commit off afk's main (AFK-11130)", () => {
    const install = { kind: "install" as const, commit: "cffafb18" };
    expect(impossibleWait(waiting(install), facts({ installNever: "cffafb18 is the id of a release build of afk" }))).toBe("cffafb18 is the id of a release build of afk");
    expect(impossibleWait(waiting(install), facts())).toBeNull();
  });

  /* Every kind impossibleWait marks, taken from impossibleWait itself over a
     wait of every kind with every fact at its impossible value, is said by
     each reader as one that can no longer happen: the revival's line, its
     news, and the card's lead (AFK-11130). A kind it learns later fails here
     until its readers do too. */
  it("has every reader of a wait it marks say it can no longer happen", () => {
    const C = "0123456789abcdef0123456789abcdef01234567";
    const every: { [K in TodoWaitKind]: Extract<TodoWait, { kind: K }> } = {
      todo: { kind: "todo", todoId: "t", ref: "AFK-1" },
      session: { kind: "session", name: "afk/do/AFK-9" },
      health: { kind: "health", url: "http://tier.example/health", commit: C },
      sitting: { kind: "sitting" },
      card: { kind: "card" },
      role: { kind: "role", role: "ops manager" },
      origin: { kind: "origin", sessionId: "s", name: "AFK-9" },
      guardrail: { kind: "guardrail", holdId: "h" },
      verdicts: { kind: "verdicts", repo: "afk", through: C, roles: [] },
      verify: { kind: "verify", verificationId: "v", repo: "afk", branch: "b", round: 1 },
      landing: { kind: "landing", landingId: "l", repo: "afk", branch: "b" },
      accepted: { kind: "accepted", repo: "afk", branch: "b", head: C },
      room: { kind: "room", cellId: "cell-1", holder: "session:s1", since: "2026-11-16T15:00:00.000Z", need: 5 },
      copy: { kind: "copy", group: "afk-tw-afk-1-copy", name: "copy", state: "queued", place: 1 },
      delivery: { kind: "delivery", target: "hub", repo: "afk", commit: C },
      install: { kind: "install", commit: C },
      colima_restart: { kind: "colima_restart", after: "2026-10-25T00:00:00.000Z" },
      check: { kind: "check", check: { kind: "key_vault_secret", vault: "v", secret: "s" } },
      written: { kind: "written", condition: "the world turns" },
      occurrence: { kind: "occurrence", occurrence: { on: "export" }, after: "2026-10-25T00:00:00.000Z" },
      needs: { kind: "needs" },
    };
    const impossible = facts({ deliveryGone: "gone", healthNever: "never", installNever: "off main", issueGone: "gone", originGone: "gone", occurrenceGone: "gone" });
    const marked: string[] = [];
    for (const wait of Object.values(every) as TodoWait[]) {
      const why = impossibleWait(waiting(wait), impossible);
      if (!why) continue;
      marked.push(wait.kind);
      const met = { ...wait, impossible: why } as TodoWait;
      expect([wait.kind, String(restRevivalMessage({ ref: "AFK-1", restAt: null, restWhy: "w", waitOn: met }))]).toEqual([wait.kind, expect.stringContaining(`it can no longer happen, because ${why}`)]);
      expect([wait.kind, waitCarriesOutcome(met)]).toEqual([wait.kind, true]);
      expect([wait.kind, waitKind(met).lead(met)]).toEqual([wait.kind, "The wait can no longer be met"]);
    }
    expect(marked.sort()).toEqual(["card", "delivery", "guardrail", "health", "install", "needs", "occurrence", "origin", "role", "sitting", "todo"]);
  });

  it("judges nothing met, live, or of a kind it doesn't name", () => {
    expect(impossibleWait({ waitOn: { kind: "card" }, waitMetAt: "2026-10-20T00:00:00Z" }, facts())).toBeNull();
    expect(impossibleWait(waiting({ kind: "card" }), facts({ live: true }))).toBeNull();
    expect(impossibleWait(waiting({ kind: "session", name: "afk/do/AFK-9" }), facts())).toBeNull();
    expect(impossibleWait({ waitOn: null, waitMetAt: null }, facts())).toBeNull();
  });
});

/** A todo on Activity whose Do ended now. */
async function parked(productId?: string) {
  const product = productId ?? (await createProduct(`Park stuck ${Math.random()}`)).id;
  const todo = await createTodo(product, "parked", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  await appendSessionEvent(row.id, "session_ended", { by: "finished" });
  return { todo, row };
}

const question = (productId: string, todoId: string, sessionId: string) => ({
  productId,
  todoId,
  sessionId,
  question: "Which region?",
  options: [{ label: "uksouth" }, { label: "westeurope" }],
});

beforeEach(async () => {
  for (const t of await listOpenOnActivity()) await setTodoOnActivity(BY_PLATFORM, t.id, false);
});

describe("what a todo still has out", () => {
  it("counts questions neither answered nor withdrawn, with whom each is held for, and answers still to tell", async () => {
    const { todo, row } = await parked();
    const other = await parked();
    const q1 = await deferQuestion(question(todo.productId, todo.id, row.id));
    await holdQuestion({ ...question(todo.productId, todo.id, row.id), heldFor: "ops_manager", heldOn: other.todo.productId });
    const gone = await deferQuestion(question(todo.productId, todo.id, row.id));
    await withdrawDeferredQuestion(gone.id, "the Do withdrew it");
    const out = await questionsOutFor([todo.id, other.todo.id]);
    expect(out.get(todo.id)!.heldFor.sort()).toEqual([null, "ops_manager"].sort());
    expect(out.get(todo.id)!.heldOn.sort()).toEqual([null, other.todo.productId].sort());
    expect(out.get(todo.id)!.untold).toBe(0);
    expect(out.has(other.todo.id)).toBe(false);
    expect(q1.id).toBeTruthy();
  });
});

describe("a run of rests", () => {
  it("keeps its start across re-rests in other words, and starts again on new_wait, an event wait, or a return to Activity", async () => {
    const { todo } = await parked();
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const since = async () => (await parkAgesFor([todo.id])).get(todo.id)!;

    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "Google's quota, pending since 19 Oct", for: "blocked" });
    const first = (await since()).restSince!;
    expect(first).not.toBeNull();
    await setTodoRest(BY_PLATFORM, todo.id, null);
    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "Google's quota, still withheld as of 26 Oct", for: "blocked" });
    expect((await since()).restSince).toBe(first);

    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "a DNS change settling", for: "blocked" }, { newWait: true });
    const second = (await since()).restSince!;
    expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first));
    expect(second).not.toBe(first);

    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "your answer" });
    expect((await since()).restSince).toBeNull();
    expect((await since()).waitSetAt).not.toBeNull();
    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "a soak", for: "proving" });
    const third = (await since()).restSince!;
    expect(third).not.toBeNull();

    await setTodoOnActivity(BY_PLATFORM, todo.id, false);
    await new Promise((r) => setTimeout(r, 5));
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "a soak", for: "proving" });
    expect(Date.parse((await since()).restSince!)).toBeGreaterThan(Date.parse(third));
  });
});

describe("the park sweep and a wait nothing can meet", () => {
  function world(over: Partial<ParkWorld> = {}) {
    const surfaced: string[] = [];
    const w: ParkWorld = {
      liveTodoIds: async () => new Set(),
      healthRead: async (wait) => ({ read: await readHealth(wait.url), environment: null }),
      healthCarries: async () => false,
      conditions: conditionWorld(),
      impossible: async (todos, healthNever) => await impossibleWaits(todos, healthNever),
      surface: async (todoId) => {
        surfaced.push(todoId);
        return true;
      },
      nudge: () => {},
      deliverHeld: () => {},
      ...over,
    };
    return { w, surfaced };
  }

  it("meets a card wait whose questions were withdrawn, so its Do is revived saying so", async () => {
    const { todo, row } = await parked();
    const q = await deferQuestion(question(todo.productId, todo.id, row.id));
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "your answer to: Which region?" });
    expect((await parkSweep(world().w)).met).toEqual([]);

    await withdrawDeferredQuestion(q.id, "withdrawn");
    expect((await parkSweep(world().w)).met).toEqual([todo.id]);
    const met = (await getTodo(todo.id)) as Todo;
    expect(met.waitMetAt).not.toBeNull();
    expect(waitKind(met.waitOn!).lead(met.waitOn!)).toBe("The wait can no longer be met");
    expect(restRevivalMessage(met)).toContain(
      "not as you hoped: it can no longer happen, because every question it waited on has been withdrawn",
    );
  });

  describe("an install wait (AFK-11130)", () => {
    const saved = process.env.AFK_HISTORY_PLATFORM;
    beforeEach(async () => {
      const afk = await createProduct(`afk-11130 park ${Math.random().toString(36).slice(2, 8)}`);
      await createProductRepo(afk.id, "afk");
      afkMain.slug = afk.slug!;
      afkMain.commits = new Set(["b42c2dd0eef2a4a0a98e431514cfdb1b504043f2"]);
      process.env.AFK_HISTORY_PLATFORM = afk.slug!;
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.AFK_HISTORY_PLATFORM;
      else process.env.AFK_HISTORY_PLATFORM = saved;
    });

    it("meets one on a commit off afk's main, read in afk's copy for another product's todo, so its Do is revived saying so", async () => {
      const { todo } = await parked();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "install", commit: "b42c2dd0eef2a4a0a98e431514cfdb1b504043f2" }, why: "the hub runs b42c2dd" });
      expect((await parkSweep(world().w)).met).toEqual([]);

      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "install", commit: "cffafb18" }, why: "the hub runs cffafb18" });
      expect((await parkSweep(world().w)).met).toEqual([todo.id]);
      const met = (await getTodo(todo.id)) as Todo;
      expect(waitKind(met.waitOn!).lead(met.waitOn!)).toBe("The wait can no longer be met");
      expect(restRevivalMessage(met)).toContain(
        "not as you hoped: it can no longer happen, because cffafb18 is no commit of afk's, so no install of afk will ever carry it: name the commit of afk's main an install must carry instead",
      );
    });

    it("leaves one where afk's main can't be read", async () => {
      process.env.AFK_HISTORY_PLATFORM = `${afkMain.slug}-elsewhere`;
      const { todo } = await parked();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "install", commit: "cffafb18" }, why: "the hub runs cffafb18" });
      expect((await parkSweep(world().w)).met).toEqual([]);
    });

    it("judges against main read after the waits were listed, so a commit landed during the tick stands", async () => {
      const landed = "d00dfeedd00dfeedd00dfeedd00dfeedd00dfeed";
      const { todo } = await parked();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "install", commit: landed }, why: "the hub runs what I landed" });
      // Another card's health read, which the tick makes after listing the parked cards and before it judges what can't be met, lands the commit.
      const { todo: other } = await parked();
      await setTodoWait(BY_PLATFORM, other.id, { on: { kind: "health", url: "http://127.0.0.1:9/health", commit: landed }, why: "the tier runs it" });
      const tick = world({
        healthRead: async () => {
          afkMain.commits.add(landed);
          return { read: { state: "unanswered", read: "bad port" }, environment: null } as never;
        },
      });
      expect((await parkSweep(tick.w)).met).not.toContain(todo.id);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    });
  });

  it("meets a role wait held for a role switched off", async () => {
    const product = await createProduct(`Park role ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const { todo, row } = await parked(product.id);
    await holdQuestion({ ...question(product.id, todo.id, row.id), heldFor: "ops_manager" });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "role", role: "ops manager" }, why: "the ops manager's answer" });
    expect((await parkSweep(world().w)).met).toEqual([]);
    await setProductRole(product.id, "ops_manager", false);
    expect((await parkSweep(world().w)).met).toEqual([todo.id]);
    expect(restRevivalMessage((await getTodo(todo.id))!)).toContain("the ops manager is off on this product");
  });

  it("leaves a role wait held for another product's role while that role is on there (AFK-2383)", async () => {
    const elsewhere = await createProduct(`Park role elsewhere ${Math.random()}`);
    await setProductRole(elsewhere.id, "ops_manager", true);
    const { todo, row } = await parked();
    await holdQuestion({ ...question(todo.productId, todo.id, row.id), heldFor: "ops_manager", heldOn: elsewhere.id });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "role", role: "ops manager" }, why: "the ops manager's answer" });
    expect((await parkSweep(world().w)).met).toEqual([]);
    await setProductRole(elsewhere.id, "ops_manager", false);
    expect((await parkSweep(world().w)).met).toEqual([todo.id]);
    expect(restRevivalMessage((await getTodo(todo.id))!)).toContain("the ops manager is off on the product it was asked of");
  });

  it("meets an origin wait whose origin is gone, or has no conversation to resume, but not one that can still answer", async () => {
    const { todo, row } = await parked();
    const origin = await createSession("product", todo.productId, "Explore AFK-9");
    await setSessionCliId(origin.id, "cli-origin");
    await holdQuestion({ ...question(todo.productId, todo.id, row.id), heldFor: "origin" });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "origin", sessionId: origin.id, name: "AFK-9" }, why: "AFK-9's answer to: Which region?" });
    expect((await parkSweep(world().w)).met).toEqual([]);

    const ended = await parked();
    const cold = await createSession("product", ended.todo.productId, "Explore AFK-10");
    await holdQuestion({ ...question(ended.todo.productId, ended.todo.id, ended.row.id), heldFor: "origin" });
    await setTodoWait(BY_PLATFORM, ended.todo.id, { on: { kind: "origin", sessionId: cold.id, name: "AFK-10" }, why: "AFK-10's answer" });
    const gone = await parked();
    await holdQuestion({ ...question(gone.todo.productId, gone.todo.id, gone.row.id), heldFor: "origin" });
    await setTodoWait(BY_PLATFORM, gone.todo.id, { on: { kind: "origin", sessionId: crypto.randomUUID(), name: "AFK-11" }, why: "AFK-11's answer" });

    expect((await parkSweep(world().w)).met.sort()).toEqual([ended.todo.id, gone.todo.id].sort());
    expect(restRevivalMessage((await getTodo(ended.todo.id))!)).toContain(
      "AFK-10, whom its questions are held for, can no longer answer them: it has no conversation to resume",
    );
    expect(restRevivalMessage((await getTodo(gone.todo.id))!)).toContain(
      "AFK-11, whom its questions are held for, can no longer answer them: the store no longer has its session",
    );
    expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
  });

  it("meets a health wait whose URL answers 2xx without a commit, saying what it read, but not one that 404s, fails or is down (AFK-2733)", async () => {
    let answer: { status: number; body: string } = { status: 200, body: JSON.stringify({ version: "tier-68b3da8d", pid: 1 }) };
    const server = createServer((_req, res) => {
      res.statusCode = answer.status;
      res.setHeader("content-type", "application/json");
      res.end(answer.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/version`;
    try {
      const { todo } = await parked();
      for (const status of [404, 503]) {
        answer = { status, body: "{}" };
        await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "health", url, commit: "fde6031" }, why: "the tier carrying fde6031" });
        expect((await parkSweep(world().w)).met).toEqual([]);
      }
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "health", url: "http://127.0.0.1:9/health", commit: "fde6031" }, why: "the tier carrying fde6031" });
      expect((await parkSweep(world().w)).met).toEqual([]);

      answer = { status: 200, body: JSON.stringify({ version: "tier-68b3da8d", pid: 1 }) };
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "health", url, commit: "fde6031" }, why: "the tier carrying fde6031" });
      expect((await parkSweep(world().w)).met).toEqual([todo.id]);
      const met = (await getTodo(todo.id)) as Todo;
      expect(waitKind(met.waitOn!).lead(met.waitOn!)).toBe("The wait can no longer be met");
      expect(restRevivalMessage(met)).toContain(
        `not as you hoped: it can no longer happen, because ${url} answers without a \`commit\`, so a wait on it would never be met — it read 200, application/json: {"version":"tier-68b3da8d","pid":1}`,
      );
    } finally {
      server.close();
    }
  });

  it("leaves a wait alone while its Do is live", async () => {
    const { todo } = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "your answer" });
    expect((await parkSweep(world({ liveTodoIds: async () => new Set([todo.id]) }).w)).met).toEqual([]);
  });

  it("doesn't put a park to its filer a second time once the stuck check has asked about it", async () => {
    const { todo } = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "afk/do/AFK-9" }, why: "word from AFK-9" });
    const asked = world({ stuckAsked: async () => true });
    expect((await parkSweep(asked.w, Date.now() + PARK_STALE_MS + 60_000)).surfaced).toEqual([]);
    expect((await getTodo(todo.id))!.parkSurfacedAt).toBeNull();

    const lead = await createSession("product", todo.productId, "Delivery lead", "delivery_lead");
    const { stuckAskedSince } = await import("@/lib/store/bound/delivery-lead");
    expect(await stuckAskedSince(todo.id, new Date(Date.now() - 60_000).toISOString())).toBe(false);
    await recordStaleAsks(todo.productId, lead.id, [{ todoId: todo.id, filerSessionId: null, batch: "day:x", kind: "stuck", why: "parked" }]);
    expect(await stuckAskedSince(todo.id, new Date(Date.now() - 60_000).toISOString())).toBe(true);
    const real = world({ stuckAsked: stuckAskedSince });
    expect((await parkSweep(real.w, Date.now() + PARK_STALE_MS + 60_000)).surfaced).toEqual([]);
  });
});
