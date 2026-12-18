import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeck } from "@/lib/store/bound/decks";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createEpic, setEpicAcceptance, setTodoEpic } from "@/lib/store/bound/epics";
import { needsOf, setTodoNeeds } from "@/lib/store/bound/needs";
import { createProduct, getProduct, getTodo, askReadiness, setProductRole, setTodoOnActivity } from "@/lib/store/bound/products";
import { listPlacements } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { appendTodoBody, createTodo, setTodoState, updateTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import { askForReadiness, awaitingReadiness, READINESS_RETRY_MS, type ReadinessWorld } from "./readiness";
import { sweep, type SweepWorld } from "./ready-sweep";
import { setLocalCeiling } from "./capacity";
import { roleWakes } from "./role-wakes";
import { liveRoles } from "./role-sessions";
import { queue } from "./order-testing";
import type { HarnessTool, TextTool } from "./harness-tool";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * The readiness check (AFK-527): on a sitting product with an ops manager, a
 * readied todo waits for the ops manager's check before the sweep starts it,
 * the platform asks for the check and retries it, and what the check files
 * holds the work until it closes.
 */

function tool(tools: HarnessTool[], name: string): TextTool {
  const t = tools.find((x) => x.name === name) as TextTool | undefined;
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

const run = async (tools: HarnessTool[], name: string, args: object) =>
  JSON.parse(await tool(tools, name).run(args as never));

const SHOP_283 = [
  "1. A server at the venue takes a card payment on the iPhone with Tap to Pay.",
  "Setup: Stripe test-mode keys for Acme's own account in stg's secrets; the Tap to Pay entitlement requested through Stripe and Apple.",
  "Journey: a server takes a contactless payment on the till's iPhone and the kitchen sees the order paid.",
].join("\n");

async function sittingProduct(opts: { ops?: boolean; pm?: boolean } = {}) {
  const product = await createProduct(`Readiness ${Math.random().toString(36).slice(2)}`);
  if (opts.pm ?? true) await setProductRole(product.id, "product_manager", true);
  if (opts.ops ?? true) await setProductRole(product.id, "ops_manager", true);
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
  await setDocAccepted(policy.id, true);
  const ops = await createSession("product", product.id, "Readiness check", "ops_manager");
  const pm = await createSession("product", product.id, "Demo", "product_manager");
  return {
    product: (await getProduct(product.id))!,
    opsTools: await productTools(product.id, ops.id),
    pmTools: await productTools(product.id, pm.id),
  };
}

function sweepWorld() {
  const live: { id: string; status: SessionStatus }[] = [];
  const started: string[] = [];
  const w: SweepWorld = {
    liveSessions: () => live,
    startFailed: async () => [],
    retryAnswers: async () => false,
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
      started.push((await getTodo(todoId))!.ref);
    },
    reviveRest: async () => null,
  };
  return { w, started };
}

function readinessWorld(products: () => Promise<Awaited<ReturnType<typeof createProduct>>[]>, live = false) {
  const told: string[][] = [];
  const woke: string[] = [];
  const w: ReadinessWorld = {
    products,
    tell: async (productId, refs) => {
      if (live) told.push(refs);
      else woke.push(productId);
      return true;
    },
  };
  return { w, told, woke };
}

// Readying and check_readiness tick the real sweep, whose readiness ask
// would wake a real ops manager: stand the session manager in.
function stubSessions() {
  vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: false, reason: "already-live" });
  vi.spyOn(liveRoles, "liveRoleOf").mockResolvedValue(undefined);
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Place these todos' rows, and stamp the ask the sweep's tick stamps on what enters the order (AFK-1184). */
async function placeAsked(ids: string[]) {
  await queue(ids);
  await askReadiness(ids);
}

describe("the gate", () => {
  it("holds a readied todo on a sitting product with an ops manager until its check is recorded", async () => {
    stubSessions();
    await setLocalCeiling(5);
    const { product, opsTools } = await sittingProduct();
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    await placeAsked([work.id]);
    expect(awaitingReadiness((await getTodo(work.id))!, product)).toBe(true);
    const { w, started } = sweepWorld();
    await sweep(w);
    expect(started).not.toContain(work.ref);

    await run(opsTools, "record_readiness", { checks: [{ todo: work.ref }] });
    await sweep(w);
    expect(started).toContain(work.ref);
  });

  it("waits on nothing where the product has no ops manager, or holds no sitting", async () => {
    const { product } = await sittingProduct({ ops: false });
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    expect(awaitingReadiness(work, product)).toBe(false);
    const bare = await createProduct(`Bare ${Math.random()}`);
    await setProductRole(bare.id, "ops_manager", true);
    expect(awaitingReadiness(await createTodo(bare.id, "x", BY_HUMAN), await getProduct(bare.id))).toBe(false);
  });

  it("holds the work behind what the check filed until those close done", async () => {
    stubSessions();
    await setLocalCeiling(5);
    const { product, opsTools } = await sittingProduct();
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    const replay = await createTodo(product.id, "Event log replay", BY_HUMAN);
    await placeAsked([work.id, replay.id]);
    const key = await run(opsTools, "file_ask", {
      title: "Stripe test key for Tap to Pay",
      steps: [{ text: "invite afk@acme.example to Stripe as Developer" }],
      wall: "not_invited",
      platform: "Stripe",
      why: "afk@acme.example is not a member of Stripe",
      tried: "no Stripe key in the vaults; the identity is not invited, so it cannot mint one (https://docs.stripe.com/api/restricted_keys)",
      for: [work.ref],
      at_assembly: "shop-stripe is in platform-secrets-prod",
    });
    const apple = {
      title: "Tap to Pay entitlement",
      steps: [{ text: "request the Tap to Pay on iPhone entitlement from Apple for the till's bundle id" }],
      wall: "named_person",
      platform: "Apple",
      why: "Apple keeps entitlement requests to the Account Holder",
      tried: "no API requests an entitlement; the identity is a member, not the Account Holder",
      for: [work.ref],
    };
    // The work already needs the Stripe ask, so the first call hands it back (AFK-3311).
    expect(await run(opsTools, "file_ask", apple)).toMatchObject({ notFiledYet: apple.title, openAsks: [{ ref: key.ref }] });
    const entitlement = await run(opsTools, "file_ask", apple);
    const trust = await run(opsTools, "file_trust", {
      title: "Read stg's event log",
      body: "A read-only query of stg's event log.",
      for: [replay.ref],
      old_string: "logs and get.",
      new_string: "logs, get, and a read-only query of the event log.",
    });
    const checked = await run(opsTools, "record_readiness", {
      checks: [{ todo: work.ref }, { todo: replay.ref, note: "criterion 1 reads stg's event log" }],
    });
    expect(checked.checked).toEqual([
      { ref: work.ref, holds: [`${key.ref} (ask)`, `${entitlement.ref} (ask)`] },
      { ref: replay.ref, holds: [`${trust.ref} (trust)`] },
    ]);
    expect((await getTodo(replay.id))!.body).toMatch(/Readiness checked.*needs .*trust: Read stg's event log.*criterion 1 reads/);

    const { w, started } = sweepWorld();
    await sweep(w);
    expect(started).toEqual([]);
    await setTodoState(BY_PLATFORM, key.ref, "closed", "done");
    await setTodoState(BY_PLATFORM, entitlement.ref, "closed", "done");
    await setTodoState(BY_PLATFORM, trust.ref, "closed", "done");
    await sweep(w);
    expect(started.sort()).toEqual([work.ref, replay.ref].sort());
    expect((await needsOf(work.id)).needs).toHaveLength(2);
  });

  it("re-asks the check when the criteria are rewritten, the todo's own or its epic's", async () => {
    stubSessions();
    const { product, opsTools, pmTools } = await sittingProduct();
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    await run(pmTools, "set_acceptance", { on: work.ref, text: SHOP_283 });
    await run(opsTools, "record_readiness", { checks: [{ todo: work.ref }] });
    await run(pmTools, "set_acceptance", { on: work.ref, text: SHOP_283 });
    expect((await getTodo(work.id))!.readinessCheckedAt).not.toBeNull();
    await run(pmTools, "set_acceptance", { on: work.ref, text: `${SHOP_283}\n2. And a refund.` });
    expect((await getTodo(work.id))!.readinessCheckedAt).toBeNull();

    const epic = await createEpic({ productId: product.id, title: "Payments" });
    const member = await createTodo(product.id, "Refunds", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await run(opsTools, "record_readiness", { checks: [{ todo: member.ref }] });
    await setEpicAcceptance(epic.id, SHOP_283);
    expect((await getTodo(member.id))!.readinessCheckedAt).toBeNull();
  });
});

/*
 * AFK-10210: an exploration's todo on a product whose product manager is on
 * goes without criteria until afk hands it to the product manager, so the
 * check is asked of it only once criteria cover it, on it or on its epic.
 */
describe("an exploration's filing", () => {
  it("is asked of the check only once criteria cover it, and the sweep starts none before", async () => {
    stubSessions();
    await setLocalCeiling(5);
    const { product, opsTools, pmTools } = await sittingProduct();
    const explorer = await createSession("product", product.id, "Explore");
    const explorerTools = await productTools(product.id, explorer.id);
    const filed = await run(explorerTools, "add_todo", { title: "Tap to Pay", body: "Settled with the person." });
    const person = await createTodo(product.id, "A person's own", BY_HUMAN);
    await placeAsked([filed.id, person.id]);
    const products = async () => [(await getProduct(product.id))!];
    const { w, told } = readinessWorld(products, true);
    await askForReadiness(Date.now(), w);
    expect(told).toEqual([[person.ref]]);
    expect((await run(opsTools, "read_readiness", {})).todos.map((t: { ref: string }) => t.ref)).toEqual([person.ref]);
    const { w: sw, started } = sweepWorld();
    await sweep(sw);
    expect(started).not.toContain(filed.ref);

    await run(pmTools, "set_acceptance", { on: filed.ref, text: SHOP_283 });
    await askForReadiness(Date.now(), w);
    expect(told.at(-1)).toEqual([filed.ref]);
  });

  it("is covered by its epic's criteria too, and a Do's filing waits on nothing of the kind", async () => {
    stubSessions();
    const { product } = await sittingProduct();
    const explorer = await createSession("product", product.id, "Explore");
    const filed = await run(await productTools(product.id, explorer.id), "add_todo", { title: "Refunds", body: "b" });
    const doer = await createSession("todo", (await createTodo(product.id, "the Do's", BY_HUMAN)).id, "Do", "do");
    const found = await createTodo(product.id, "Found", { creator: "agent", sessionId: doer.id });
    // A codebase pass shares an exploration's surface, and its found work waits on nothing of the kind either.
    const pass = await createSession("product", product.id, "Codebase pass", "architecture");
    const passFound = await run(await productTools(product.id, pass.id), "add_todo", { title: "A pass's finding", body: "b" });
    await placeAsked([filed.id, found.id, passFound.id]);
    const products = async () => [(await getProduct(product.id))!];
    const { w, told } = readinessWorld(products, true);
    await askForReadiness(Date.now(), w);
    expect([...told[0]].sort()).toEqual([found.ref, passFound.ref].sort());
    const epic = await createEpic({ productId: product.id, title: "Payments" });
    await setTodoEpic(BY_PLATFORM, filed.id, epic.id);
    await setEpicAcceptance(epic.id, SHOP_283);
    await askForReadiness(Date.now(), w);
    expect(told.at(-1)).toEqual([filed.ref]);
  });
});

describe("at assembly", () => {
  it("check_readiness asks without placing, and read_readiness and read_deck show what waits", async () => {
    stubSessions();
    const { product, opsTools, pmTools } = await sittingProduct();
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    await run(pmTools, "set_acceptance", { on: work.ref, text: SHOP_283 });
    const asked = await run(pmTools, "check_readiness", { todos: [work.ref] });
    expect(asked).toEqual({ checking: [work.ref], alreadyChecked: [] });
    expect(await listPlacements([product.id])).toEqual([]);

    const read = await run(opsTools, "read_readiness", {});
    expect(read.todos).toEqual([
      expect.objectContaining({ ref: work.ref, acceptance: SHOP_283, holds: [] }),
    ]);
    await createDeck(product.id);
    expect((await run(pmTools, "read_deck", {})).readinessPending).toEqual([work.ref]);

    // A step's fence reads as its first line of code (AFK-10865).
    const login = await run(opsTools, "file_ask", {
      title: "Sign in to Azure",
      steps: [{ text: "Run this in your terminal:\n\n```bash\naz login\naz account show\n```" }],
      wall: "identity_check",
      platform: "Azure",
      why: "Azure's sign-in takes the person's own MFA",
      tried: "no service principal reaches the tenant yet",
      for: [work.ref],
      at_assembly: "az account show names the tenant",
    });
    expect((await run(opsTools, "read_readiness", {})).todos[0].holds).toEqual([
      { ref: login.ref, hold: "ask", title: "Sign in to Azure", steps: ["Run this in your terminal: `az login` …"] },
    ]);
    await setTodoState(BY_PLATFORM, login.ref, "closed", "done");

    await run(opsTools, "record_readiness", { checks: [{ todo: work.ref }] });
    expect((await run(pmTools, "read_deck", {})).readinessPending).toEqual([]);
    expect((await getTodo(work.id))!.body).toMatch(/needs nothing from outside a session/);
    expect(await run(pmTools, "check_readiness", { todos: [work.ref] })).toEqual({
      checking: [],
      alreadyChecked: [work.ref],
    });
  });

  it("tells the live assembling product manager when a check lands mid-assembly", async () => {
    stubSessions();
    const { product, opsTools } = await sittingProduct();
    const assembler = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id, { dueAt: null, sessionId: assembler.id });
    const sent: { text: string; type: string }[] = [];
    vi.spyOn(liveRoles, "liveRoleOf").mockResolvedValue({
      id: assembler.id,
      holdsWordsForTurnEnd: () => false,
      sendPlatformMessage: async (text: string, event: { type: string }) => void sent.push({ text, type: event.type }),
      // Up already, so its start never fails (AFK-4905's told start-failure).
      ifStartFails: () => {},
    } as never);
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    // Square, not Stripe: another test's Stripe ask would hand this one back for its platform (AFK-7278).
    const key = await run(opsTools, "file_ask", {
      title: "Square test key",
      steps: [{ text: "invite afk@acme.example to Square as Developer" }],
      wall: "not_invited",
      platform: "Square",
      why: "afk@acme.example is not a member of Square",
      tried: "no Square key in the vaults; the identity is not invited, so it cannot mint one (https://developer.squareup.com/reference/square/oauth-api)",
      for: [work.ref],
    });
    await run(opsTools, "record_readiness", { checks: [{ todo: work.ref }] });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("readiness_checked");
    expect(sent[0].text).toContain(`${work.ref}: needs ${key.ref} (ask)`);
    // No deck reports it any more (AFK-1955): the ask is in the Inbox.
    expect(sent[0].text).not.toMatch(/edit_slide|information slide/);
    expect(sent[0].text).toContain("Any ask or amendment is already in the user's Inbox. Ask the user nothing about it.");
  });

  it("refuses where nothing checks readiness", async () => {
    const { product, pmTools } = await sittingProduct({ ops: false });
    const work = await createTodo(product.id, "x", BY_HUMAN);
    await expect(run(pmTools, "check_readiness", { todos: [work.ref] })).rejects.toThrow(/no ops manager/);
  });
});

describe("where nothing checks readiness", () => {
  it("read_readiness lists nothing and says why, and record_readiness refuses, with only the ops manager on", async () => {
    stubSessions();
    const { product, opsTools } = await sittingProduct({ pm: false });
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    await placeAsked([work.id]);
    expect(awaitingReadiness((await getTodo(work.id))!, product)).toBe(false);

    const read = await run(opsTools, "read_readiness", {});
    expect(read.todos).toEqual([]);
    expect(read.why).toMatch(/no product manager on.*starts once its needs are met, unchecked/);

    const before = (await getTodo(work.id))!;
    await expect(run(opsTools, "record_readiness", { checks: [{ todo: work.ref }] })).rejects.toThrow(
      /no product manager on.*Nothing was recorded/,
    );
    const after = (await getTodo(work.id))!;
    expect(after.readinessCheckedAt).toBeNull();
    expect(after.body).toBe(before.body);
  });

  it("read_readiness says nothing of why where the check runs", async () => {
    stubSessions();
    const { product, opsTools } = await sittingProduct();
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    await placeAsked([work.id]);
    const read = await run(opsTools, "read_readiness", {});
    expect(read).toEqual({ todos: [expect.objectContaining({ ref: work.ref })] });
  });
});

describe("asking the ops manager", () => {
  it("wakes it once for what is due, tells a live one instead, and retries what came to nothing", async () => {
    const { product } = await sittingProduct();
    const a = await createTodo(product.id, "a", BY_HUMAN);
    const b = await createTodo(product.id, "b", BY_HUMAN);
    await placeAsked([a.id]);
    const t0 = Date.parse("2026-10-05T08:00:00Z");
    const asleep = readinessWorld(async () => [product]);
    expect(await askForReadiness(t0, asleep.w)).toEqual([product.id]);
    expect(asleep.woke).toEqual([product.id]);
    // Already sent, and not yet due a retry.
    expect(await askForReadiness(t0 + 60_000, asleep.w)).toEqual([]);

    // A newly readied todo is sent to the live ops manager as a message.
    await placeAsked([b.id]);
    const awake = readinessWorld(async () => [product], true);
    expect(await askForReadiness(t0 + 120_000, awake.w)).toEqual([product.id]);
    expect(awake.told).toEqual([[b.ref]]);
    expect(awake.woke).toEqual([]);

    // Unchecked past the retry: both go again.
    expect(await askForReadiness(t0 + 120_000 + READINESS_RETRY_MS, asleep.w)).toEqual([product.id]);
    expect(asleep.woke).toEqual([product.id, product.id]);
  });

  it("stamps nothing when the wake is refused, so the next tick tries again", async () => {
    const { product } = await sittingProduct();
    const a = await createTodo(product.id, "a", BY_HUMAN);
    await placeAsked([a.id]);
    const refused: ReadinessWorld = {
      products: async () => [product],
      tell: async () => false,
    };
    expect(await askForReadiness(Date.now(), refused)).toEqual([]);
    expect((await getTodo(a.id))!.readinessWokenAt).toBeNull();
  });

  /* AFK-654. The stamp is a claim taken before the send: two ticks at once
     send one ask, and a send that throws gives the claim back. */
  it("sends once across overlapping ticks, and puts the stamp back when the send throws", async () => {
    const { product } = await sittingProduct();
    const a = await createTodo(product.id, "a", BY_HUMAN);
    await placeAsked([a.id]);
    const t0 = Date.parse("2026-10-06T08:00:00Z");
    const asleep = readinessWorld(async () => [product]);
    const [one, two] = await Promise.all([askForReadiness(t0, asleep.w), askForReadiness(t0, asleep.w)]);
    expect([...one, ...two]).toEqual([product.id]);
    expect(asleep.woke).toEqual([product.id]);
    const stamped = (await getTodo(a.id))!.readinessWokenAt;
    expect(stamped).toBe(new Date(t0).toISOString());

    const broken: ReadinessWorld = {
      products: async () => [product],
      tell: async () => {
        throw new Error("socket closed");
      },
    };
    await expect(askForReadiness(t0 + READINESS_RETRY_MS, broken)).rejects.toThrow(/socket closed/);
    expect((await getTodo(a.id))!.readinessWokenAt).toBe(stamped);
  });

  it("appends a check's line to the body as it is at the write", async () => {
    const { product } = await sittingProduct();
    const a = await createTodo(product.id, "a", BY_HUMAN, "First.  \n");
    await updateTodo(BY_PLATFORM, a.id, { body: "Edited since the read." });
    expect((await appendTodoBody(BY_PLATFORM, a.id, "**Readiness checked**."))!.body).toBe("Edited since the read.\n\n**Readiness checked**.");
    const empty = await createTodo(product.id, "b", BY_HUMAN, "  \n");
    expect((await appendTodoBody(BY_PLATFORM, empty.id, "Line."))!.body).toBe("Line.");
  });
});

/*
 * AFK-1677. A todo whose needs can only be filed once one of its needs
 * delivers is deferred until that need closes: neither listed nor asked
 * about, nor started, until then; listed and asked again once it closes,
 * done or won't do.
 */
describe("deferring the check", () => {
  async function deferredWork() {
    const { product, opsTools, pmTools } = await sittingProduct();
    const elsewhere = await createProduct(`Platform ${Math.random().toString(36).slice(2)}`);
    const credential = await createTodo(elsewhere.id, "Deliver the read credential", BY_HUMAN);
    const work = await createTodo(product.id, "Read the platform's orders", BY_HUMAN);
    const other = await createTodo(product.id, "Unrelated", BY_HUMAN);
    await setTodoNeeds(BY_PLATFORM, work.id, [credential.id]);
    await placeAsked([work.id, other.id]);
    return { product, opsTools, pmTools, credential, work, other };
  }

  it("leaves a deferred todo out of read_readiness, the asks and the sweep until its need closes done", async () => {
    stubSessions();
    await setLocalCeiling(5);
    const { product, opsTools, credential, work, other } = await deferredWork();
    const t0 = Date.parse("2026-10-20T08:00:00Z");
    const asleep = readinessWorld(async () => [product]);
    expect(await askForReadiness(t0, asleep.w)).toEqual([product.id]);

    const out = await run(opsTools, "defer_readiness", { todo: work.ref, until: credential.ref, note: "the trust names the credential's host" });
    expect(out).toEqual({ deferred: { ref: work.ref, until: credential.ref } });
    expect((await getTodo(work.id))!.body).toMatch(new RegExp(`Readiness deferred.*until ${credential.ref} closes\\. the trust names`));
    const read = await run(opsTools, "read_readiness", {});
    expect(read.todos.map((t: { ref: string }) => t.ref)).toEqual([other.ref]);
    expect(read.deferred).toEqual([
      expect.objectContaining({ ref: work.ref, until: credential.ref, note: "the trust names the credential's host" }),
    ]);

    // The other is checked: nothing is left to ask about, past every retry.
    await run(opsTools, "record_readiness", { checks: [{ todo: other.ref }] });
    expect(await askForReadiness(t0 + 10 * READINESS_RETRY_MS, asleep.w)).toEqual([]);
    expect(asleep.woke).toEqual([product.id]);
    const { w, started: all } = sweepWorld();
    // The sweep reaches every product the file made: only these two are this test's.
    const mine = () => all.filter((r) => r === work.ref || r === other.ref);
    await sweep(w);
    expect(mine()).toEqual([other.ref]);

    // The need closes done: the work is listed and asked about at the next tick.
    await setTodoState(BY_PLATFORM, credential.id, "closed", "done");
    expect((await run(opsTools, "read_readiness", {})).todos.map((t: { ref: string }) => t.ref)).toEqual([work.ref]);
    expect(await askForReadiness(t0 + 10 * READINESS_RETRY_MS + 60_000, asleep.w)).toEqual([product.id]);
    await sweep(w);
    expect(mine()).toEqual([other.ref]);
    await run(opsTools, "record_readiness", { checks: [{ todo: work.ref }] });
    expect(await run(opsTools, "read_readiness", {})).toEqual({ todos: [] });
    await sweep(w);
    expect(mine()).toEqual([other.ref, work.ref]);
  });

  it("lists it again once its need closes won't do, its edge is cut, or its criteria are rewritten", async () => {
    stubSessions();
    const listed = async (tools: HarnessTool[]) =>
      (await run(tools, "read_readiness", {})).todos.map((t: { ref: string }) => t.ref).sort();

    const a = await deferredWork();
    await run(a.opsTools, "defer_readiness", { todo: a.work.ref, until: a.credential.ref });
    expect(await listed(a.opsTools)).toEqual([a.other.ref]);
    await setTodoState(BY_PLATFORM, a.credential.id, "closed", "wont_do");
    expect(await listed(a.opsTools)).toEqual([a.work.ref, a.other.ref].sort());

    const b = await deferredWork();
    await run(b.opsTools, "defer_readiness", { todo: b.work.ref, until: b.credential.ref });
    await setTodoNeeds(BY_PLATFORM, b.work.id, []);
    expect(await listed(b.opsTools)).toEqual([b.work.ref, b.other.ref].sort());

    const c = await deferredWork();
    await run(c.opsTools, "defer_readiness", { todo: c.work.ref, until: c.credential.ref });
    await run(c.pmTools, "set_acceptance", { on: c.work.ref, text: SHOP_283 });
    expect(await listed(c.opsTools)).toEqual([c.work.ref, c.other.ref].sort());
    // The rewrite ended the deferral, so restoring the edge brings nothing back.
    await setTodoNeeds(BY_PLATFORM, c.work.id, [c.credential.id]);
    expect(await listed(c.opsTools)).toEqual([c.work.ref, c.other.ref].sort());
  });

  it("refuses an until that is not an open need, and a todo already checked", async () => {
    stubSessions();
    const { opsTools, credential, work, other } = await deferredWork();
    await expect(run(opsTools, "defer_readiness", { todo: work.ref, until: other.ref })).rejects.toThrow(
      new RegExp(`not one of ${work.ref}'s needs.*its open needs: ${credential.ref}`),
    );
    await run(opsTools, "record_readiness", { checks: [{ todo: other.ref }] });
    await expect(run(opsTools, "defer_readiness", { todo: other.ref, until: credential.ref })).rejects.toThrow(/already checked/);
    await setTodoState(BY_PLATFORM, credential.id, "closed", "done");
    await expect(run(opsTools, "defer_readiness", { todo: work.ref, until: credential.ref })).rejects.toThrow(/already closed/);
  });
});
