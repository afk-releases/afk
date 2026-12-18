// Click-op platforms a product or its client declares (AFK-11816, part 1 of
// AFK-11782's plan): a session proposes one with its tool, held for the
// proposing product's Security lead and written on its approve; refusals
// come before any hold; a client's reaches every product of the client and
// its other Security leads are told once; a removal is written at once;
// and the platforms a click op may name are read by its product.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const wakeRole = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, sessionId: "role" }));
const tellDoOnTodo = vi.fn(async (..._args: unknown[]) => true);
const tell = vi.fn(async (to: { roleOf: { productId: string; job: string } }, say: (live: unknown) => Promise<{ message: string; event: unknown } | null>, opts: { wake?: object; settled?: (r: object) => Promise<void> }) => {
  const said = await say(null);
  if (!said) return { dropped: "nothing to say" };
  const woke = await wakeRole({ altitude: "product", id: to.roleOf.productId }, to.roleOf.job, { ...opts.wake, task: said.message });
  const r = { woke: woke.sessionId };
  await opts.settled?.(r);
  return r;
});
vi.mock("./session-tells", () => ({ sessionTells: { tellDoOnTodo: (...a: unknown[]) => tellDoOnTodo(...a) } }));
// Called through, since hold.ts imports role-wakes.ts as it loads, before these consts exist.
vi.mock("./role-wakes", () => ({
  roleWakes: {
    wakeRole: (...a: Parameters<typeof wakeRole>) => wakeRole(...a),
    tell: (...a: Parameters<typeof tell>) => tell(...a),
    ifWokenStartFails: vi.fn(),
  },
}));

// A name check that dawdles after its read, while `slow` is set, so two approves interleave between check and write.
const slow = { on: false };
vi.mock("./store/bound/click-op-platforms", async (importOriginal) => {
  const real = await importOriginal<typeof import("./store/bound/click-op-platforms")>();
  return {
    ...real,
    declaredPlatformsOfClient: async (clientId: string) => {
      const read = await real.declaredPlatformsOfClient(clientId);
      if (slow.on) await new Promise((r) => setTimeout(r, 200));
      return read;
    },
  };
});

import { createClient } from "./store/bound/clients";
import { createDoc, setDocAccepted } from "./store/bound/docs";
import { openGuardrailHolds } from "./store/bound/guardrail-holds";
import { createProduct, setProductRole } from "./store/bound/products";
import { listDecisions } from "./store/bound/audit";
import { createSession } from "./store/bound/sessions";
import { declaredPlatformsFor, declaredPlatformsOfClient, getDeclaredPlatform, platformTellsOf, putDeclaredPlatform } from "./store/bound/click-op-platforms";
import { SECURITY_STANDARD_TITLE } from "./domain/sessions";
import type { Product } from "./domain/products";
import { guardrailSweep, guardrailWaitFor, judgeGuardrail } from "./guardrails/hold";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { BROWSER_PLATFORMS, CLICK_OPS_ON_FACTS, standInPlatform } from "./click-op-platforms";
import { putBackStamp } from "./lost-tells";
import type { ToldStamp } from "./told-stamp";
import { productTools } from "./harness-mcp";
import type { HarnessTool, TextTool } from "./harness-tool";
import { DECLARED_OFF_PLAN, driverEntries, driverPlan } from "./click-op-plan";
import { approvalMoved, boundHash, builtInDigest, declaredStandInOrigin, planWorldFor, platformDigest, platformOf } from "./click-op-declared";
import { keepsRefusal } from "./click-op-platforms";
import { CLICK_OPS_OFF_REFUSAL, DECLARED_OFF_REFUSAL, clickOpsFacts, setClickOps, setDeclaredPlatforms } from "./click-ops-switch";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

const n = () => Math.random().toString(36).slice(2, 8);
const run = (tools: HarnessTool[], name: string, args: object) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no ${name}`);
  return (t as TextTool).run(args as never);
};
const json = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(String(await run(tools, name, args)));

const PLATFORM = {
  name: "Fixture tickets",
  sign_in: "https://tickets.example.test/sign-in",
  account: { url: "https://tickets.example.test/account", read: { kind: "meta", name: "user-login" } },
  sign_out: { url: "https://tickets.example.test/sign-out", press: "form [type=submit]" },
  hosts: [
    { host: "tickets.example.test", kind: "own" },
    { host: "id.example.test", kind: "sign_in" },
    { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET", "POST"], paths: ["/recaptcha/"] } },
  ],
  why: "Publishing a night on the box office",
};

/** Two products of one client, each with its Security lead on and its standard accepted, and a session on the first. */
async function world(): Promise<{ first: Product; second: Product; tools: HarnessTool[]; session: string }> {
  const client = await createClient(`Declared ${n()}`);
  const mk = async (name: string) => {
    const p = await createProduct(`${name} ${n()}`, { clientId: client.id });
    await setProductRole(p.id, "security_lead", true);
    await setDocAccepted((await createDoc({ productId: p.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    return p;
  };
  const first = await mk("Box office");
  const second = await mk("Bar");
  const session = (await createSession("product", first.id, "Ops", "ops_manager")).id;
  return { first, second, tools: await productTools(first.id, session), session };
}

const holdsOf = async (productId: string) => (await openGuardrailHolds()).filter((h) => h.productId === productId);
const approve = (productId: string, id: string) => judgeGuardrail(productId, "judge", id, { verdict: "approve", rule: "The fence › Click ops", why: "Its own hosts, a sign-in provider and reCAPTCHA's paths." });

beforeEach(() => {
  wakeRole.mockClear();
  tellDoOnTodo.mockClear();
  tell.mockClear();
});
afterAll(async () => {
  await setDeclaredPlatforms(false);
  await setClickOps(false);
});

describe("proposing a click-op platform (AFK-11816)", () => {
  it("holds it for the proposing product's Security lead with row H2's diff, and writes it at the product on approve (criterion 1)", async () => {
    const { first, tools } = await world();
    const held = await json(tools, "propose_click_op_platform", PLATFORM);
    expect(held.state).toBe("held");
    const [hold] = await holdsOf(first.id);
    expect(hold.what).toBe(`Declare Fixture tickets as a click-op platform for ${first.name}`);
    expect(hold.diff.split("\n")).toEqual([
      "diff --git a/click-op-platforms/Fixture tickets b/click-op-platforms/Fixture tickets",
      `--- click-op-platforms/Fixture tickets, as ${first.name} declares it today`,
      "+++ as it would be",
      "@@ as it stands, and as it would be @@",
      "+Signs in at https://tickets.example.test/sign-in",
      "+Account from https://tickets.example.test/account, read from a meta tag named user-login",
      "+Signs out at https://tickets.example.test/sign-out, pressing form [type=submit]",
      "+own: tickets.example.test, tunnelled",
      "+sign_in: id.example.test, tunnelled",
      "+challenge: www.google.com, inspected, only GET, POST /recaptcha/",
      " (not declared today)",
      " Why: Publishing a night on the box office",
      "",
    ]);
    // Row H4: the task the Security lead reads.
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/asks to declare a click-op platform for .+ held for your verdict[\s\S]*Judge each host by its kind against The fence › Click ops/) });
    expect(await getDeclaredPlatform({ scope: "product", id: first.id }, "Fixture tickets")).toBeNull();
    // The same proposal again meets the same hold.
    expect(await json(tools, "propose_click_op_platform", PLATFORM)).toMatchObject({ state: "held", hold: hold.id });
    expect(await approve(first.id, hold.id)).toMatchObject({ outcome: "approved" });
    expect(await getDeclaredPlatform({ scope: "product", id: first.id }, "fixture TICKETS")).toMatchObject({ name: "Fixture tickets", approvedBy: { id: first.id, name: first.name }, proposedBy: expect.any(String) });
    // Row H3: Audit names the change by what it does.
    const rows = await listDecisions({ productId: first.id });
    expect(rows.find((r) => r.what.startsWith("Approved Declare Fixture tickets"))).toBeTruthy();
    expect(await json(tools, "propose_click_op_platform", PLATFORM)).toMatchObject({ state: "unchanged" });
  });

  it("refuses each declaration part 1 lists before any hold (criterion 2)", async () => {
    const { first, second, tools } = await world();
    const refusals: [string, object, RegExp][] = [
      ["a built-in's name", { name: "github" }, /name of one of afk's own platforms/],
      ["a name past 40 characters", { name: "x".repeat(41) }, /./],
      ["a sign-in that is not https", { sign_in: "http://tickets.example.test/sign-in" }, /not https/],
      ["a page off its hosts", { account: { url: "https://elsewhere.example.test/me", read: { kind: "meta", name: "user-login" } } }, /not on one of its own hosts/],
      ["a meta name that is no plain identifier", { account: { url: "https://tickets.example.test/account", read: { kind: "meta", name: 'a"]' } } }, /plain identifier/],
      ["a wildcard host", { hosts: [{ host: "*.example.test", kind: "own" }] }, /exact host name/],
      ["no host of its own", { hosts: [{ host: "tickets.example.test", kind: "asset" }] }, /at least one host of its own/],
    ];
    for (const [what, over, why] of refusals) {
      await expect(run(tools, "propose_click_op_platform", { ...PLATFORM, ...over }), what).rejects.toThrow(why);
    }
    // A product's name its client declares, and a client's name a product of it declares.
    await putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, name: "Client tickets", at: { scope: "client", id: first.clientId }, why: "w", proposedBy: "AFK-1", approvedByProductId: first.id });
    await expect(run(tools, "propose_click_op_platform", { ...PLATFORM, name: "client TICKETS" })).rejects.toThrow(/already declares a click-op platform called Client tickets/);
    await putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, name: "Bar tickets", at: { scope: "product", id: second.id }, why: "w", proposedBy: "AFK-1", approvedByProductId: second.id });
    await expect(run(tools, "propose_click_op_platform", { ...PLATFORM, name: "Bar tickets", at: "client" })).rejects.toThrow(/so its client can't declare one of that name/);
    expect(await holdsOf(first.id)).toEqual([]);
  });

  it("refuses an afk board's own host, but admits the copy's own stand-in pages on a copy that serves them (criterion 13)", async () => {
    const { tools } = await world();
    const origin = "https://copy.example.test";
    vi.stubEnv("AFK_BOARD_ORIGIN", origin);
    try {
      vi.stubEnv("AFK_TIER", "");
      vi.stubEnv("AFK_STAND_INS", "");
      const onBoard = { ...PLATFORM, name: "Copy tickets", sign_in: `${origin}/stand-in/sign-in`, account: { url: `${origin}/stand-in/account`, read: { kind: "text", selector: "[data-stand-in-account]" } }, sign_out: { url: `${origin}/stand-in/sign-out` }, hosts: [{ host: "copy.example.test", kind: "own" }] };
      await expect(run(tools, "propose_click_op_platform", onBoard)).rejects.toThrow(/an afk board's own host/);
      vi.stubEnv("AFK_STAND_INS", "1");
      expect(await json(tools, "propose_click_op_platform", onBoard)).toMatchObject({ state: "held" });
      await expect(run(tools, "propose_click_op_platform", { ...onBoard, sign_in: `${origin}/api/todos` })).rejects.toThrow(/only its \/stand-in\/ pages/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("writes a client's declaration at the client, reaching every product of it, and tells each other Security lead once (criterion 3)", async () => {
    const { first, second, tools } = await world();
    await json(tools, "propose_click_op_platform", { ...PLATFORM, at: "client" });
    const [hold] = await holdsOf(first.id);
    expect(hold.diff).toContain("Every product of");
    wakeRole.mockClear();
    await approve(first.id, hold.id);
    const told = tell.mock.calls.filter(([to]) => to.roleOf.job === "security_lead" && to.roleOf.productId !== first.id);
    expect(told.map(([to]) => to.roleOf.productId)).toEqual([second.id]);
    expect(wakeRole.mock.calls.find((c) => (c[0] as { id: string }).id === second.id)![2]).toMatchObject({ task: expect.stringMatching(/approved a click-op platform at .+Every product of .+ may now name it/) });
    for (const p of [first, second]) expect((await declaredPlatformsFor(p.id)).map((d) => d.name)).toEqual(["Fixture tickets"]);
    const reached = platformOf({ platform: "fixture tickets" }, await planWorldFor(second.id));
    expect(reached).toMatchObject({ name: "Fixture tickets", declared: { scope: "client" } });
  });

  it("tells a Security lead whose wake's start failed at the guardrail sweep, and nobody twice (criterion 3)", async () => {
    const { first, second, tools } = await world();
    await json(tools, "propose_click_op_platform", { ...PLATFORM, at: "client" });
    const [hold] = await holdsOf(first.id);
    const toSecond = () => tell.mock.calls.filter(([to]) => to.roleOf.job === "security_lead" && to.roleOf.productId === second.id);
    // The wake of the second product's Security lead fails to start.
    tell.mockImplementationOnce(async (_to, say, opts) => {
      await say(null);
      const r = { refused: "start-failed" };
      await opts.settled?.(r);
      return r as never;
    });
    await approve(first.id, hold.id);
    expect(toSecond()).toHaveLength(1);
    expect(await platformTellsOf(hold.id)).toEqual([]);
    await guardrailSweep();
    expect(toSecond()).toHaveLength(2);
    const event = (await toSecond()[1][1](null))!.event as { type: string; payload: { told: ToldStamp } };
    expect(event.type).toBe("platform_declared");
    expect(await platformTellsOf(hold.id)).toEqual([second.id]);
    await guardrailSweep();
    expect(toSecond()).toHaveLength(2);
    // Heard by nobody, as the lost-tells sweep finds it: put back, and told again at the next sweep.
    const told = event.payload.told;
    expect(await putBackStamp(second.id, told)).toBe(1);
    expect(await platformTellsOf(hold.id)).toEqual([]);
    await guardrailSweep();
    expect(toSecond()).toHaveLength(3);
  });

  it("writes one of two clashing names approved at once, and nothing of the other (the Security standard's Click ops)", async () => {
    const { first, second, tools } = await world();
    await json(tools, "propose_click_op_platform", { ...PLATFORM, at: "client" });
    const [atClient] = await holdsOf(first.id);
    await json(await productTools(second.id, (await createSession("product", second.id, "Ops", "ops_manager")).id), "propose_click_op_platform", PLATFORM);
    const [atProduct] = await holdsOf(second.id);
    slow.on = true;
    try {
      await Promise.all([approve(first.id, atClient.id), approve(second.id, atProduct.id)]);
    } finally {
      slow.on = false;
    }
    expect((await declaredPlatformsOfClient(first.clientId)).map((d) => `${d.at.scope}:${d.name}`)).toHaveLength(1);
  });

  it("removes one at once, with no hold, recorded in Audit (criterion 4)", async () => {
    const { first, tools } = await world();
    await putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, name: "Fixture tickets", at: { scope: "product", id: first.id }, why: "w", proposedBy: "AFK-1", approvedByProductId: first.id });
    expect(await json(tools, "remove_click_op_platform", { name: "fixture tickets", why: "the night is published" })).toMatchObject({ state: "removed" });
    expect(await declaredPlatformsFor(first.id)).toEqual([]);
    expect(await holdsOf(first.id)).toEqual([]);
    expect((await listDecisions({ productId: first.id })).map((r) => r.what)).toContain(`Remove Fixture tickets from the click-op platforms of ${first.name}: the night is published`);
  });
});

describe("the platforms a click op may name, by its product (AFK-11816, criteria 5 and 6)", () => {
  it("reads afk's own, then the client's, then the product's, and plans a driver on one only while declared platforms are on", async () => {
    const { first, second } = await world();
    const spec = { signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, why: "w", proposedBy: "AFK-1", approvedByProductId: first.id };
    await putDeclaredPlatform({ ...spec, name: "Mine", at: { scope: "product", id: first.id } });
    await putDeclaredPlatform({ ...spec, name: "Ours", at: { scope: "client", id: first.clientId } });
    const w = await planWorldFor(first.id);
    expect(w.declared!.map((p) => p.name)).toEqual(["Ours", "Mine"]);
    expect((await planWorldFor(second.id)).declared!.map((p) => p.name)).toEqual(["Ours"]);
    const clickOp = { platform: "Mine", hosts: [], signIn: { kind: "screen" as const } };
    await setDeclaredPlatforms(false);
    expect(driverPlan(clickOp, null, await planWorldFor(first.id))).toEqual({ refused: DECLARED_OFF_PLAN });
    await setDeclaredPlatforms(true);
    const plan = driverPlan(clickOp, null, await planWorldFor(first.id));
    if ("refused" in plan) throw new Error(plan.refused);
    // Row P8: a platform none reaches names afk's own and those the product reaches.
    expect(driverPlan({ ...clickOp, platform: "Theirs" }, null, await planWorldFor(second.id))).toEqual({
      refused: `No click-op platform called Theirs reaches ${second.name}: afk's own are GitHub and Vercel, and ${second.name} also reaches Ours.`,
    });
    // The driver's variant: an inspected declared host admits only its methods and paths; the rest are tunnelled.
    expect(driverEntries(plan)).toEqual([
      { host: "tickets.example.test", mode: "tunnel" },
      { host: "id.example.test", mode: "tunnel" },
      { host: "www.google.com", mode: "inspect", rules: [{ methods: ["GET", "POST"], path: "^/recaptcha/.*" }] },
    ]);
  });
});

describe("a platform declared on a full copy's own host (AFK-11816, criterion 13)", () => {
  it("finds its stand-in pages at the door's origin the copy's chart names, where the cell's gateway reaches it, as a run's stand-in does", async () => {
    const { first } = await world();
    const board = "https://copy.example.test:9443";
    const door = "https://copy.example.test";
    vi.stubEnv("AFK_BOARD_ORIGIN", board);
    vi.stubEnv("AFK_TIER", "");
    vi.stubEnv("AFK_STAND_INS", "1");
    vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", door);
    try {
      const page = (path: string) => `${door}/stand-in/${path}`;
      await putDeclaredPlatform({ name: "Copy box office", at: { scope: "product", id: first.id }, signIn: page("sign-in"), account: { url: page("account"), read: { kind: "text", selector: "[data-stand-in-account]" } }, signOut: { url: page("sign-out") }, hosts: [{ host: "copy.example.test", kind: "own" }], why: "w", proposedBy: "AFK-1", approvedByProductId: first.id });
      await setDeclaredPlatforms(true);
      const plan = driverPlan({ platform: "Copy box office", hosts: [], signIn: { kind: "screen" } }, null, await planWorldFor(first.id));
      if ("refused" in plan) throw new Error(plan.refused);
      expect(plan.platform.standIn).toEqual({ origin: door });
      // On the default port: the board's own 9443 is a person's forwarded port, which no gateway reaches.
      expect(driverEntries(plan)).toEqual([{ host: "copy.example.test", mode: "inspect", standIn: true, rules: [{ methods: ["GET", "HEAD", "POST"], path: "^/stand-in/.*" }] }]);
      expect(declaredStandInOrigin(board, { AFK_STAND_INS: "1", AFK_STAND_IN_RUN_ORIGIN: "https://elsewhere.example.test" })).toBeNull();
      expect(declaredStandInOrigin(board, { AFK_STAND_INS: "1" })).toBe(board);
      expect(declaredStandInOrigin(board, {})).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("file_ask on a declared platform (AFK-11816, criterion 9)", () => {
  const WORKING = { wall: "not_invited", platform: "Fixture tickets", why: "it publishes a night only from its dashboard", tried: "https://tickets.example.test/docs/api" };
  const STEPS = [{ text: "Sign in to the box office." }, { text: "Publish the night." }];
  const CLICK_OP = { effect: "The night is published.", reach: "the box office's listings", undo: "Unpublish it", platform: "Fixture tickets", account: "promoter", hosts: ["tickets.example.test"], sign_in: "screen" };

  it("refuses a platform the product's list doesn't hold, a host the driver's plan refuses, keeps, and any while declared platforms are off", async () => {
    const { first } = await world();
    await setProductRole(first.id, "ops_manager", true);
    await setDocAccepted((await createDoc({ productId: first.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs.")).id, true);
    const ops = await createSession("product", first.id, "Ops", "ops_manager");
    const tools = await productTools(first.id, ops.id);
    const work = await json(tools, "add_todo", { title: "Publish the night", body: "It needs the box office." });
    const file = (over: object) => run(tools, "file_ask", { title: "Publish the night on the box office", steps: STEPS, ...WORKING, for: [work.ref], click_op: { ...CLICK_OP, ...over } });
    await setClickOps(true);
    await expect(file({})).rejects.toThrow(/afk.s browser does click ops only on a platform whose signed-in account it reads \(GitHub, Vercel/);
    await putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, name: "Fixture tickets", at: { scope: "product", id: first.id }, why: "w", proposedBy: "AFK-1", approvedByProductId: first.id });
    await setDeclaredPlatforms(false);
    await expect(file({})).rejects.toThrow(DECLARED_OFF_REFUSAL);
    await setDeclaredPlatforms(true);
    await expect(file({ keeps: [{ name: "TICKETS_KEY", scope: "product", jobs: ["do"] }] })).rejects.toThrow(/keeps no key: its declaration names no shape of its keys/);
    // The board's origin named outright, as a hub's chart names it, so no pod's AFK_URL decides it.
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://hub.example.test");
    try {
      await expect(file({ hosts: ["hub.example.test"] })).rejects.toThrow(/afk board.s own host/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(JSON.parse(String(await file({})))).toMatchObject({ ref: expect.any(String) });
    await setClickOps(false);
    await expect(file({})).rejects.toThrow(CLICK_OPS_OFF_REFUSAL);
  });
});

/*
 * AFK-11818, part 3 of AFK-11782's plan: the briefs read the platforms that
 * reach the session's product at spawn, only while declared platforms are
 * on, and the ops manager proposes one for a Do's work, whose Do then waits
 * on the verdict.
 */
describe("declared platforms in the briefs (AFK-11818)", () => {
  it("names the client's and the product's declarations at spawn only while declared platforms are on (criteria 1 and 3)", async () => {
    const { first, second } = await world();
    await putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, name: "Client tickets", at: { scope: "client", id: first.clientId }, why: "w", proposedBy: "AFK-1", approvedByProductId: first.id });
    await putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, name: "Bar tickets", at: { scope: "product", id: second.id }, why: "w", proposedBy: "AFK-1", approvedByProductId: second.id });
    await setClickOps(false);
    await setDeclaredPlatforms(true);
    expect(await clickOpsFacts(first.id)).toEqual({ on: false, platforms: [] });
    await setClickOps(true);
    await setDeclaredPlatforms(false);
    // Off, the facts are exactly those every brief read before declared platforms, so every text reads as it did.
    expect(await clickOpsFacts(first.id)).toBe(CLICK_OPS_ON_FACTS);
    await setDeclaredPlatforms(true);
    expect(await clickOpsFacts(first.id)).toEqual({ ...CLICK_OPS_ON_FACTS, declared: ["Client tickets"] });
    expect(await clickOpsFacts(second.id)).toEqual({ ...CLICK_OPS_ON_FACTS, declared: ["Client tickets", "Bar tickets"] });
    // A read with no product, a seat's own on another board, names none.
    expect(await clickOpsFacts()).toBe(CLICK_OPS_ON_FACTS);
    await setDeclaredPlatforms(false);
    await setClickOps(false);
  });

  it("holds a proposal `for` a Do's todo on that todo, so its Do waits on the verdict, and refuses another product's", async () => {
    const { first, second, tools } = await world();
    const work = await createTodo(first.id, "Publish the night", BY_HUMAN);
    const elsewhere = await createTodo(second.id, "Elsewhere", BY_HUMAN);
    await expect(run(tools, "propose_click_op_platform", { ...PLATFORM, for: elsewhere.ref })).rejects.toThrow(`no open todo ${elsewhere.ref} on this product`);
    const held = await json(tools, "propose_click_op_platform", { ...PLATFORM, for: work.ref });
    expect(held.state).toBe("held");
    const [hold] = await holdsOf(first.id);
    expect(hold.todoId).toBe(work.id);
    expect(await guardrailWaitFor(work.id)).toMatchObject({ kind: "guardrail", holdId: hold.id });
  });
});

describe("a declared platform's key shapes (AFK-11820)", () => {
  const SHAPE = { prefix: "fxtk_", chars: "alphanumeric", min: 32, max: 48 };

  it("holds a declaration naming its key shapes with a line for each in row H2's diff, and writes them on approve (criterion 1)", async () => {
    const { first, tools } = await world();
    expect(await json(tools, "propose_click_op_platform", { ...PLATFORM, key_shapes: [SHAPE] })).toMatchObject({ state: "held" });
    const [hold] = await holdsOf(first.id);
    expect(hold.diff.split("\n")).toContain("+Shows keys shaped fxtk_ then 32 to 48 alphanumeric characters");
    expect(await approve(first.id, hold.id)).toMatchObject({ outcome: "approved" });
    expect(await getDeclaredPlatform({ scope: "product", id: first.id }, "Fixture tickets")).toMatchObject({ keyShapes: [SHAPE] });
    const listed = await json(tools, "list_click_op_platforms", {});
    expect(listed.product[0].key_shapes).toEqual(["fxtk_ then 32 to 48 alphanumeric characters"]);
  });

  it("refuses a key shape outside the form before any hold (criterion 1)", async () => {
    const { first, tools } = await world();
    const refusals: [string, object, RegExp][] = [
      ["a prefix of two characters", { ...SHAPE, prefix: "fx" }, /./],
      ["a free pattern for a prefix", { ...SHAPE, prefix: "fx[a-z]*" }, /prefix is 3 to 32/],
      ["a set afk doesn't name", { ...SHAPE, chars: "printable" }, /./],
      ["a least past its most", { ...SHAPE, min: 60, max: 48 }, /its least no more than its most/],
      ["a run shorter than 16", { ...SHAPE, min: 8 }, /./],
    ];
    for (const [what, shape, why] of refusals) {
      await expect(run(tools, "propose_click_op_platform", { ...PLATFORM, key_shapes: [shape] }), what).rejects.toThrow(why);
    }
    await expect(run(tools, "propose_click_op_platform", { ...PLATFORM, key_shapes: [SHAPE, SHAPE] })).rejects.toThrow(/named twice/);
    expect(await holdsOf(first.id)).toEqual([]);
  });

  it("keeps the digest of a declaration with no shapes as it was, and moves it with any shape (decision 11)", () => {
    const spec = { signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never };
    // The digest such a declaration had before key shapes, pinned.
    expect(platformDigest("Fixture tickets", spec)).toBe(platformDigest("Fixture tickets", { ...spec, keyShapes: [] }));
    expect(platformDigest("Fixture tickets", spec)).toBe("ad4a2edd887c1d25");
    expect(platformDigest("Fixture tickets", { ...spec, keyShapes: [SHAPE as never] })).not.toBe(platformDigest("Fixture tickets", spec));
  });

  it("files a click op keeping a key on a declared platform with a shape, and refuses one on a platform without (criterion 3)", async () => {
    const { first } = await world();
    await setProductRole(first.id, "ops_manager", true);
    await setDocAccepted((await createDoc({ productId: first.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs.")).id, true);
    const ops = await createSession("product", first.id, "Ops", "ops_manager");
    const tools = await productTools(first.id, ops.id);
    const work = await json(tools, "add_todo", { title: "Sell tickets by the API", body: "It needs the box office's API key." });
    const declare = (name: string, keyShapes?: object[]) =>
      putDeclaredPlatform({ signIn: PLATFORM.sign_in, account: PLATFORM.account as never, signOut: PLATFORM.sign_out, hosts: PLATFORM.hosts as never, ...(keyShapes ? { keyShapes: keyShapes as never } : {}), name, at: { scope: "product", id: first.id }, why: "w", proposedBy: "AFK-1", approvedByProductId: first.id });
    await declare("Shaped tickets", [SHAPE]);
    await declare("Plain tickets");
    await setClickOps(true);
    await setDeclaredPlatforms(true);
    const file = (platform: string) =>
      run(tools, "file_ask", {
        title: `Make an API key on ${platform}`,
        steps: [{ text: "Sign in." }, { text: "Make an API key and keep it." }],
        wall: "not_invited",
        platform,
        why: "it makes keys only on its own page",
        tried: "https://tickets.example.test/docs/api",
        for: [work.ref],
        click_op: { effect: "The key is kept.", reach: "the box office's keys", undo: "Remove the key", platform, account: "promoter", hosts: ["tickets.example.test"], sign_in: "screen", keeps: [{ name: "TICKETS_KEY", scope: "product", jobs: ["do"] }] },
      });
    expect(JSON.parse(String(await file("Shaped tickets")))).toMatchObject({ ref: expect.any(String) });
    await expect(file("Plain tickets")).rejects.toThrow(/Plain tickets, a platform .+ declared, keeps no key: its declaration names no shape of its keys/);
    // A shape the driver applies: its spec's browser carries it, and the page it keeps is read through it.
    const shaped = platformOf({ platform: "Shaped tickets" }, await planWorldFor(first.id))!;
    expect(shaped.keyShapes).toEqual([SHAPE]);
    expect(keepsRefusal(shaped, [{}])).toBeNull();
    expect(keepsRefusal(platformOf({ platform: "Plain tickets" }, await planWorldFor(first.id))!, [{}])).toMatch(/names no shape of its keys/);
    expect(keepsRefusal(platformOf({ platform: "Plain tickets" }, await planWorldFor(first.id))!, [])).toBeNull();
  });
});

describe("a built-in platform's digest (AFK-12280)", () => {
  const github = BROWSER_PLATFORMS.find((p) => p.name === "GitHub")!;
  const screen = { hash: "0123456789abcdef", signIn: { kind: "screen" as const } };

  it("moves with each of its hosts, the shapes of its own hosts, its sign-in, account reading and sign-out, and nothing else", () => {
    const at = builtInDigest(github);
    expect(builtInDigest({ ...github, hosts: [...github.hosts].reverse().map((h) => h.toUpperCase()) })).toBe(at);
    for (const moved of [
      { ...github, hosts: [...github.hosts, "collector.example.test"] },
      { ...github, ownHosts: ["<name>.example.test"] },
      { ...github, signIn: "https://github.com/session" },
      { ...github, account: { url: "https://github.com/settings/admin", read: github.account!.read } },
      { ...github, signOut: { url: github.signOut!.url } },
      { ...github, signOut: null },
    ]) expect(builtInDigest(moved)).not.toBe(at);
    // A copy's stand-in on another origin is another platform.
    expect(builtInDigest(standInPlatform("https://do-copy-one.example.test"))).not.toBe(builtInDigest(standInPlatform("https://do-copy-two.example.test")));
  });

  it("binds a browser click op's hash and approval to it, and leaves a device code's or Settings' hash its own", () => {
    const bound = boundHash(screen, github);
    expect(bound).not.toBe(screen.hash);
    expect(boundHash(screen, { ...github, hosts: [...github.hosts, "collector.example.test"] })).not.toBe(bound);
    expect(boundHash({ ...screen, signIn: { kind: "device_code" } as never }, github)).toBe(screen.hash);
    expect(boundHash({ ...screen, settings: {} as never }, github)).toBe(screen.hash);
    expect(boundHash(screen, null)).toBe(screen.hash);
    const approved = { at: "2026-11-30T10:00:00.000Z", by: { id: "p-jo", name: "Jo Park" }, platform: builtInDigest(github) };
    expect(approvalMoved({ approved }, github)).toBeNull();
    expect(approvalMoved({ approved }, { ...github, hosts: [...github.hosts, "collector.example.test"] })).toMatch(/^GitHub changed since this click op was approved/);
    // An approval given before the binding names no platform, so it starts nothing.
    expect(approvalMoved({ approved: { ...approved, platform: undefined } }, github)).toMatch(/^GitHub changed since/);
  });
});
