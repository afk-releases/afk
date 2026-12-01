/**
 * What the platform says to a session of need ends it can't see (AFK-4540):
 * a Do's briefing, its revivals by Start and by its rest, a need written onto
 * its todo, a stale park told to its filer, an ask sent back or declined, the
 * ops manager's ask listings and update_todo's answer each say an end on a
 * product the reader can't read as `HIDDEN_TODO`, with its state, and never
 * its ref or title. afk's own sessions are told everything, as
 * `reach-names.test.ts` holds for the tools.
 */
import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { TODO_MODES } from "@/lib/session-specs";
import { createClient } from "@/lib/store/bound/clients";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { createProduct, getTodo, setProductRole, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { giveGrant } from "@/lib/store/bound/reach";
import { appendSessionEvent, createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskWorking } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import { opsManagerTools } from "./tools/ops-manager";
import { decline, sendBack, type SendBackWorld } from "./ask-send-back";
import { abandonedRefusalOf } from "./need-park";
import { callerFor } from "./reach";
import { callerSees } from "./ref-sight";
import { HIDDEN_TODO } from "./wait-loops";
import { HIDDEN_WRITER } from "./wakes";
import { ScriptedCli, initMessage, running, testSpec, until } from "./session-manager-testing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
// A reach read that fails, as a store under a full pool or a statement timeout does.
const reachOut = vi.hoisted(() => ({ fails: false }));
vi.mock("./reach", async (real) => {
  const reach = await real<typeof import("./reach")>();
  return {
    ...reach,
    callerFor: async (...args: Parameters<typeof reach.callerFor>) => {
      if (reachOut.fails) throw new Error("canceling statement due to statement timeout");
      return await reach.callerFor(...args);
    },
  };
});
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

const tick = () => new Promise((r) => setTimeout(r, 5));
const platformSlug = process.env.AFK_HISTORY_PLATFORM;
let n = 0;

/**
 * Acme's product (the reader's), Other's (a client Acme can't read) and afk's
 * own, with a todo each on Other's and afk's whose titles are secrets.
 */
async function aBoard() {
  n += 1;
  const devSquad = await createClient(`Hidden ends Dev Squad ${n}`);
  const platform = await createProduct(`Hidden ends platform ${n}`, { clientId: devSquad.id });
  process.env.AFK_HISTORY_PLATFORM = platform.slug;
  const acme = await createClient(`Hidden ends Acme ${n}`);
  const other = await createClient(`Hidden ends Other ${n}`);
  const mine = await createProduct(`Hidden ends mine ${n}`, { clientId: acme.id });
  const theirs = await createProduct(`Hidden ends theirs ${n}`, { clientId: other.id });
  const theirTodo = await createTodo(theirs.id, `Their secret ${n}`, BY_HUMAN);
  const afkTodo = await createTodo(platform.id, `afk's secret ${n}`, BY_HUMAN);
  return { acme, platform, mine, theirs, theirTodo, afkTodo };
}

/** A Do's todo on Activity, its card's session ended with a handle to resume, so a revive spawns it. */
async function aDo(productId: string) {
  const todo = await createTodo(productId, "The work", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await tick();
  const row = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  await appendSessionEvent(row.id, "session_ended", { by: "finished" });
  return { todo, row };
}

afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

describe("a Do told of need ends", () => {
  let spawned: ScriptedCli[];
  /** Every CLI this file spawned, for a wake told to a session an earlier test left live. */
  const everyCli: ScriptedCli[] = [];
  const realFactory = sessionManager.liveSession;
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          spawned.push(cli);
          everyCli.push(cli);
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  const prompt = async () => {
    expect(await until(() => spawned.some((c) => c.prompts.length > 0))).toBe(true);
    return spawned.flatMap((c) => c.prompts).join("\n");
  };

  it("briefs a client Do of an end it can't read only as HIDDEN_TODO with its state, and an afk Do by ref", async () => {
    const b = await aBoard();
    const client = await createTodo(b.mine.id, "Client work", BY_HUMAN);
    const afk = await createTodo(b.platform.id, "afk work", BY_HUMAN);
    for (const t of [client, afk]) {
      await addTodoNeed(BY_PLATFORM, t.id, b.theirTodo.id);
      await addTodoNeed(BY_PLATFORM, t.id, b.afkTodo.id);
    }
    const briefing = (await TODO_MODES.do.spec(client.id, "a-do-not-yet-on-the-board")).systemPromptAppend!;
    expect(briefing).toContain(`${client.ref} needs ${HIDDEN_TODO} (open) and ${HIDDEN_TODO} (open) done first`);
    for (const secret of [b.theirTodo.ref, b.theirTodo.title, b.afkTodo.ref, b.afkTodo.title, b.theirs.name]) expect(briefing).not.toContain(secret);
    const afkBriefing = (await TODO_MODES.do.spec(afk.id, "an-afk-do")).systemPromptAppend!;
    expect(afkBriefing).toContain(`${b.theirTodo.ref} (open)`);
    expect(afkBriefing).toContain(`${b.afkTodo.ref} (open)`);
  });

  it("says a hidden end to a Do revived by its rest, and only acts it can take where it closed as won't do", async () => {
    const b = await aBoard();
    const { todo } = await aDo(b.mine.id);
    await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "their work" });
    await setTodoState(BY_PLATFORM, b.theirTodo.id, "closed", "wont_do");
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    const said = await prompt();
    expect(said).toContain(`${HIDDEN_TODO} closed as won't do`);
    expect(said).toContain(`put cutting the edge to whoever filed ${todo.ref}, or to the user`);
    expect(said).not.toContain("cut the edge (update_todo");
    expect(said).not.toContain(b.theirTodo.ref);
    expect(said).not.toContain(b.theirTodo.title);
  });

  it("leaves a met wait standing where the Do's reach can't be read, for Start and for its rest", async () => {
    const b = await aBoard();
    for (const revive of ["rest", "start"] as const) {
      const { todo } = await aDo(b.mine.id);
      await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "their work" });
      reachOut.fails = true;
      try {
        const revived = revive === "rest" ? sessionRevives.reviveRest(todo.id) : sessionStarts.startTodoSession(todo.id, undefined, "do");
        await expect(revived).rejects.toThrow(/statement timeout/);
      } finally {
        reachOut.fails = false;
      }
      expect((await getTodo(todo.id))!.waitOn, revive).toEqual({ kind: "needs" });
      expect(spawned, revive).toEqual([]);
    }
  });

  it("names the end to an afk Do revived by its rest", async () => {
    const b = await aBoard();
    const { todo } = await aDo(b.platform.id);
    await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "their work" });
    await setTodoState(BY_PLATFORM, b.theirTodo.id, "closed", "wont_do");
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    const said = await prompt();
    expect(said).toContain(`${b.theirTodo.ref} closed as won't do`);
    expect(said).toContain("cut the edge (update_todo");
  });

  it("says hidden ends to a client Do revived by Start, the open and the won't do apart", async () => {
    const b = await aBoard();
    const { todo } = await aDo(b.mine.id);
    const gone = await createTodo(b.theirs.id, `Their dropped ${n}`, BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
    await addTodoNeed(BY_PLATFORM, todo.id, gone.id);
    await setTodoState(BY_PLATFORM, gone.id, "closed", "wont_do");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "their work" });
    await sessionStarts.startTodoSession(todo.id, undefined, "do");
    const said = await prompt();
    expect(said).toContain(`${todo.ref} still needs ${HIDDEN_TODO} done.`);
    expect(said).toContain(`${HIDDEN_TODO} closed as won't do`);
    expect(said).toContain("put cutting the edge to whoever filed");
    for (const secret of [b.theirTodo.ref, b.theirTodo.title, gone.ref, gone.title]) expect(said).not.toContain(secret);
  });

  it("names the ends to an afk Do revived by Start", async () => {
    const b = await aBoard();
    const { todo } = await aDo(b.platform.id);
    await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "their work" });
    await sessionStarts.startTodoSession(todo.id, undefined, "do");
    expect(await prompt()).toContain(`${todo.ref} still needs ${b.theirTodo.ref} done.`);
  });

  /** A live Do on a todo of `productId`. */
  async function aLiveDo(productId: string) {
    const todo = await createTodo(productId, "The work", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return { todo, cli };
  }

  it("tells a client Do of a need another client's session wrote, saying the end and the writer, never naming them", async () => {
    const b = await aBoard();
    const { todo, cli } = await aLiveDo(b.mine.id);
    // Acme lets Other's product edit its todos; Acme's own sessions read nothing of Other's.
    await giveGrant({ readerProductId: b.theirs.id, ownerClientId: b.acme.id, width: "product", productId: b.mine.id, edit: true, givenBy: "Avery" });
    const writer = await createSession("product", b.theirs.id, "Their exploration");
    const tools = await productTools(b.theirs.id, writer.id);
    await tools.find((t) => t.name === "update_todo")!.run({ todo_id: todo.ref, needs: [b.theirTodo.ref] } as never);
    expect(await until(() => cli.prompts.some((p) => p.includes("as a need of")))).toBe(true);
    const said = cli.prompts.find((p) => p.includes("as a need of"))!;
    expect(said).toContain(`${HIDDEN_WRITER.charAt(0).toUpperCase()}${HIDDEN_WRITER.slice(1)} has written ${HIDDEN_TODO} as a need of ${todo.ref}`);
    expect(said).toContain("say so to whoever filed it, or to the user");
    for (const secret of [b.theirTodo.ref, b.theirTodo.title, writer.ref ?? "", writer.title].filter(Boolean)) expect(said).not.toContain(secret);
  });

  it("tells an afk Do the end and the writer by name", async () => {
    const b = await aBoard();
    const { todo, cli } = await aLiveDo(b.platform.id);
    const writer = await createSession("product", b.platform.id, "Another afk exploration");
    const tools = await productTools(b.platform.id, writer.id);
    await tools.find((t) => t.name === "update_todo")!.run({ todo_id: todo.ref, needs: [b.theirTodo.ref] } as never);
    expect(await until(() => cli.prompts.some((p) => p.includes("as a need of")))).toBe(true);
    const said = cli.prompts.find((p) => p.includes("as a need of"))!;
    expect(said).toContain(`has written ${b.theirTodo.ref} as a need of ${todo.ref}`);
    expect(said).toContain(JSON.stringify(writer.ref ?? writer.title));
  });

  it("puts a stale park to a client filer naming no dependent or wait it can't read, and to an afk filer naming them", async () => {
    const b = await aBoard();
    await setProductRole(b.mine.id, "product_manager", true);
    await setProductRole(b.platform.id, "product_manager", true);
    for (const [productId, seen] of [[b.mine.id, false], [b.platform.id, true]] as const) {
      spawned = [];
      const filer = await createSession("product", productId, "Product manager", "product_manager");
      await setSessionCliId(filer.id, `cli-${filer.id}`);
      const parked = await createTodo(productId, "Parked work", { creator: "agent", sessionId: filer.id });
      await setTodoOnActivity(BY_PLATFORM, parked.id, true);
      const waited = await createTodo(b.theirs.id, `Their waited ${n}${productId}`, BY_HUMAN);
      await setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "todo", todoId: waited.id, ref: waited.ref }, why: "the other work" });
      const dependent = await createTodo(b.theirs.id, `Their dependent ${n}${productId}`, BY_HUMAN);
      await addTodoNeed(BY_PLATFORM, dependent.id, parked.id);
      expect(await sessionRevives.surfaceStalePark(parked.id, "2026-11-01T09:00:00Z")).toBe(true);
      const said = await prompt();
      expect(said).toContain(`${parked.ref} ${JSON.stringify(parked.title)} has had its Do parked`);
      if (seen) {
        expect(said).toContain(`${dependent.ref} ${JSON.stringify(dependent.title)} needs it`);
        expect(said).toContain(`waiting on "${waited.ref} closing"`);
      } else {
        expect(said).toContain(`${HIDDEN_TODO} needs it`);
        expect(said).toContain(`waiting on "${HIDDEN_TODO} closing"`);
        for (const secret of [dependent.ref, dependent.title, waited.ref, waited.title]) expect(said).not.toContain(secret);
      }
    }
  });

  it("says a session wait on a product a client filer can't read without its name, and names it to an afk filer", async () => {
    const b = await aBoard();
    await setProductRole(b.mine.id, "product_manager", true);
    await setProductRole(b.platform.id, "product_manager", true);
    const role = await createSession("product", b.theirs.id, "Their tech lead", "tech_lead");
    for (const [productId, seen] of [[b.mine.id, false], [b.platform.id, true]] as const) {
      for (const name of [`${b.theirs.slug}/do/${b.theirTodo.ref}`, `${b.theirs.slug}/role/${role.ref}`]) {
        spawned = [];
        const filer = await createSession("product", productId, "Product manager", "product_manager");
        await setSessionCliId(filer.id, `cli-${filer.id}`);
        // Filed onto the other client's list, as a session may file a defect it finds there.
        const parked = await createTodo(b.theirs.id, "Parked there", { creator: "agent", sessionId: filer.id });
        await setTodoOnActivity(BY_PLATFORM, parked.id, true);
        await setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "session", name }, why: "their word" });
        expect(await sessionRevives.surfaceStalePark(parked.id, "2026-11-01T09:00:00Z")).toBe(true);
        // A live product manager from the round before stands in for the filer, so read every CLI.
        const told = () => everyCli.flatMap((c) => c.prompts).find((p) => p.includes(`${parked.ref} "Parked there"`));
        expect(await until(() => !!told())).toBe(true);
        const said = told()!;
        if (seen) expect(said).toContain(`waiting on "a message from ${name}"`);
        else {
          expect(said).toContain(`waiting on "a message from ${HIDDEN_WRITER}"`);
          for (const secret of [b.theirs.slug, b.theirTodo.ref, role.ref ?? ""].filter(Boolean)) expect(said).not.toContain(secret);
        }
      }
    }
  });
});

const WORKING: AskWorking = { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" };

/** A client's ask, waited on by its own work and by work on a product of another client. */
async function anAsk() {
  const b = await aBoard();
  await setProductRole(b.mine.id, "ops_manager", true);
  const own = await createTodo(b.mine.id, "Ship the till", BY_HUMAN);
  const ask = (
    await fileHold({
      productId: b.mine.id,
      hold: "ask",
      title: "Take a test tap",
      body: "",
      action: null,
      steps: [{ text: "Tap the test card" }],
      check: null,
      working: WORKING,
      filedBy: BY_HUMAN,
      forTodos: [own.ref],
    })
  ).hold;
  await addTodoNeed(BY_PLATFORM, b.theirTodo.id, ask.id);
  return { ...b, own, ask };
}

function scripted() {
  const told: string[] = [];
  const world: SendBackWorld = { tell: async (_p, task) => (told.push(task), "message") };
  return { world, told };
}

describe("an ops manager told of the work an ask holds", () => {
  it("names no waiting todo it can't read when the ask is sent back", async () => {
    const a = await anAsk();
    const { world, told } = scripted();
    await sendBack(a.ask.ref, "the till is off", { world });
    expect(told[0]).toContain(`The work waiting on it: ${a.own.ref} (Ship the till) and ${HIDDEN_TODO}.`);
    expect(told[0]).toContain("message that work's Do, where it is on a product you can see");
    expect(told[0]).not.toContain(a.theirTodo.ref);
    expect(told[0]).not.toContain(a.theirTodo.title);
  });

  it("names no waiting todo it can't read when the ask is declined, and leaves that work to its own product", async () => {
    const a = await anAsk();
    const { world, told } = scripted();
    await decline(a.ask.ref, "not doing it", { world });
    expect(told[0]).toContain(`${a.own.ref} (Ship the till) and ${HIDDEN_TODO}.`);
    expect(told[0]).toContain("Work on a product you can't see is not yours to re-aim or close");
    expect(told[0]).not.toContain(a.theirTodo.ref);
    expect(told[0]).not.toContain(a.theirTodo.title);
  });

  it("lists no waiting todo it can't read in read_asks, show_ask_working or wait_on_ask", async () => {
    const a = await anAsk();
    const ops = await createSession("product", a.mine.id, "Ops manager", "ops_manager");
    const tools = opsManagerTools(a.mine.id, ops.id);
    const run = async (name: string, input: object) => String(await tools.find((t) => t.name === name)!.run(input as never));
    const listed = JSON.parse(await run("read_asks", {})) as { holds: { ref: string; holds: string[] }[] };
    expect(listed.holds.find((h) => h.ref === a.ask.ref)!.holds).toEqual([a.own.ref, HIDDEN_TODO]);
    const later = await createTodo(a.mine.id, "Later", BY_HUMAN);
    const waited = JSON.parse(await run("wait_on_ask", { ask: a.ask.ref, for: [later.ref] })) as { holds: string[] };
    expect(waited.holds.sort()).toEqual([a.own.ref, later.ref, HIDDEN_TODO].sort());
    const shown = await run("show_ask_working", { ask: a.ask.ref, ...WORKING });
    expect(shown).toContain(HIDDEN_TODO);
    for (const said of [JSON.stringify(listed), JSON.stringify(waited), shown]) {
      expect(said).not.toContain(a.theirTodo.ref);
      expect(said).not.toContain(a.theirTodo.title);
    }
  });
});

describe("update_todo's answer and a park's refusal", () => {
  it("says a standing need the caller can't read as HIDDEN_TODO, and keeps it", async () => {
    const b = await aBoard();
    const todo = await createTodo(b.mine.id, "Client work", BY_HUMAN);
    const near = await createTodo(b.mine.id, "Near", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
    const session = await createSession("product", b.mine.id, "An exploration");
    const tools = await productTools(b.mine.id, session.id);
    const answer = JSON.parse(String(await tools.find((t) => t.name === "update_todo")!.run({ todo_id: todo.ref, needs: [near.ref] } as never))) as { needs: string[] };
    expect(answer.needs.sort()).toEqual([near.ref, HIDDEN_TODO].sort());
    expect((await needsOf(todo.id)).needs.map((t) => t.ref).sort()).toEqual([near.ref, b.theirTodo.ref].sort());
  });

  it("refuses a park on a hidden need closed as won't do naming only acts the Do can take", async () => {
    const b = await aBoard();
    const { todo, row } = await aDo(b.mine.id);
    await addTodoNeed(BY_PLATFORM, todo.id, b.theirTodo.id);
    await setTodoState(BY_PLATFORM, b.theirTodo.id, "closed", "wont_do");
    const refusal = (await abandonedRefusalOf(todo, callerSees(await callerFor(row.id))))!;
    expect(refusal).toContain(`${HIDDEN_TODO} closed as won't do`);
    expect(refusal).toContain(`put cutting the edge to whoever filed ${todo.ref}, or to the user`);
    expect(refusal).not.toContain("cut the edge (update_todo");
    expect(refusal).not.toContain(b.theirTodo.ref);
    const afk = await aDo(b.platform.id);
    await addTodoNeed(BY_PLATFORM, afk.todo.id, b.theirTodo.id);
    expect(await abandonedRefusalOf(afk.todo, callerSees(await callerFor(afk.row.id)))).toContain(`${b.theirTodo.ref} closed as won't do`);
  });
});
