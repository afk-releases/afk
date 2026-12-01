import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { deferQuestion } from "@/lib/store/bound/deferred-questions";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { createProduct, setTodoOnActivity } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, startVerification } from "@/lib/store/bound/verifications";
import { type WorkingRead } from "@/lib/domain/chrome-status";
import { type SessionJob } from "@/lib/domain/jobs";
import { type HarnessSession, type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, localCell, resumeCell, setClientWeight, setLocalCeiling } from "./capacity";
import { roleHref } from "./session-where";
import { countStatements } from "./store/connection";
import { isWorking, jobWord, workingRead, workingSessions } from "./working";

/*
 * AFK-1274: what "working" means on the status bar and Overview — every
 * session doing something now, whatever its job, leaving out idle sessions
 * and those waiting on a person — and the Working menu's blocks.
 */

describe("isWorking", () => {
  it("counts a session mid-turn, compacting or retrying, and nothing idle, waiting on a person or over", () => {
    const working: SessionStatus[] = ["starting", "running", "compacting", "retrying"];
    const not: SessionStatus[] = ["idle", "awaiting_permission", "ended", "error"];
    for (const s of working) expect(isWorking(s, 0)).toBe(true);
    for (const s of not) expect(isWorking(s, 0)).toBe(false);
    // A stored card is the Inbox's, whatever the turn is doing.
    expect(isWorking("running", 1)).toBe(false);
  });

  it("names each job as the menu says it", () => {
    expect(jobWord("do")).toBe("Do");
    expect(jobWord("explore")).toBe("Exploration");
    expect(jobWord("security_lead")).toBe("Security lead");
    expect(jobWord("architecture")).toBe("Codebase pass");
  });
});

describe("the working sessions", () => {
  beforeEach(async () => {
    await setLocalCeiling(4);
    await resumeCell(LOCAL_CELL_ID);
  });

  async function board() {
    const squad = await createClient(`Squad ${Math.random()}`);
    const acme = await createClient(`Acme ${Math.random()}`);
    const afk = await createProduct(`afk ${Math.random()}`, { clientId: squad.id });
    const shop = await createProduct(`shop ${Math.random()}`, { clientId: acme.id });
    const todo = async (productId: string, title: string) => {
      const t = await createTodo(productId, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      return t;
    };
    const one = await todo(afk.id, "The hub runs more than one replica");
    const idle = await todo(afk.id, "An idle Do");
    const two = await todo(shop.id, "Till layouts");
    const s = {
      doOne: await createSession("todo", one.id, "Do", "do"),
      doIdle: await createSession("todo", idle.id, "Do", "do"),
      doTwo: await createSession("todo", two.id, "Do", "do"),
      lead: await createSession("product", afk.id, "Commit review", "security_lead"),
      explore: await createSession("client", squad.id, "afk as a workshop"),
      asking: await createSession("product", shop.id, "Asks you something"),
      permission: await createSession("product", shop.id, "Waits on a permission"),
    };
    await deferQuestion({ productId: shop.id, todoId: null, sessionId: s.asking.id, question: "Which?", options: [{ label: "A" }, { label: "B" }] });
    const live = [
      { id: s.doOne.id, status: "running" as const },
      { id: s.doIdle.id, status: "idle" as const },
      { id: s.doTwo.id, status: "running" as const },
      { id: s.lead.id, status: "running" as const },
      { id: s.explore.id, status: "compacting" as const },
      { id: s.asking.id, status: "running" as const },
      { id: s.permission.id, status: "awaiting_permission" as const },
    ];
    return { squad, acme, afk, shop, one, two, s, live };
  }

  it("counts every job's working session, with its product and client, and marks the Dos holding slots", async () => {
    const b = await board();
    const working = await workingSessions(b.live);
    expect(working.map((w) => [w.session.id, w.productId, w.clientId, w.slot])).toEqual([
      [b.s.doOne.id, b.afk.id, b.squad.id, true],
      [b.s.doTwo.id, b.shop.id, b.acme.id, true],
      [b.s.lead.id, b.afk.id, b.squad.id, false],
      [b.s.explore.id, null, b.squad.id, false],
    ]);
    expect(working[0]).toMatchObject({ ref: b.one.ref, title: "The hub runs more than one replica" });
  });

  it("holds no slot for a Do only answering another's questions", async () => {
    const b = await board();
    const working = await workingSessions([{ id: b.s.doOne.id, status: "running", wokenByRoute: true }]);
    expect(working.map((w) => w.slot)).toEqual([false]);
  });

  it("reads the menu: one block for the cell, its slots counting the idle Do, split by client with weights", async () => {
    const b = await board();
    await setClientWeight(LOCAL_CELL_ID, b.squad.id, 7);
    const cell = (await localCell())!;
    const read = await workingRead(b.live);
    expect(read.cells).toHaveLength(1);
    const [block] = read.cells;
    expect(block).toMatchObject({ id: cell.id, name: cell.name, kind: "local", ceiling: 4, doSlots: 3 });
    expect(block.clients.map((c) => [c.name, c.weight, c.doSessions])).toEqual([
      [b.squad.name, 7, 2],
      [b.acme.name, 1, 1],
    ]);
    const squad = block.clients[0].sessions;
    // Dos first, holding their slots; the role and the exploration after.
    expect(squad.map((r) => [r.ref, r.job, r.slot])).toEqual([
      [b.one.ref, "Do", true],
      [b.s.lead.ref, "Security lead", false],
      [b.s.explore.ref, "Exploration", false],
    ]);
    expect(squad[0].href).toBe(`/sessions/${b.s.doOne.id}`);
    expect(squad[1].title).toBe("Commit review");
  });
});

/*
 * AFK-2177: the Working menu and Overview's working tile read their
 * sessions in one pass, so what they cost doesn't grow with how many are
 * working, and the answer is what it was.
 */
describe("the working read's cost", () => {
  const running: string[] = [];

  beforeEach(async () => {
    await setLocalCeiling(40);
    await resumeCell(LOCAL_CELL_ID);
  });

  afterEach(async () => {
    for (const id of running.splice(0)) await updateLanding(id, { state: "failed", result: { error: "done with it" } });
  });

  /** As `listLive` hands them over: each with what it holds of itself from birth. */
  type Live = { id: string; status: SessionStatus; wokenByRoute?: boolean; known: null | { altitude: HarnessSession["altitude"]; attachId: string; job: SessionJob; mode: HarnessSession["mode"] } };
  const liveOf = (s: HarnessSession, status: SessionStatus = "running"): Live => ({
    id: s.id,
    status,
    known: { altitude: s.altitude, attachId: s.attachId, job: s.job, mode: s.mode },
  });

  /**
   * Three products across two clients, and on them `dos` working Dos,
   * spread across the three, beside one of everything else: a role's
   * session, an exploration, an idle Do holding its slot, a Do only
   * answering, a live Verify and two running landings, one an
   * exploration's; and, `adopted`, a Do whose identity the map hasn't read.
   */
  async function board(dos: number, opts: { adopted?: boolean } = {}) {
    const squad = await createClient(`Squad ${Math.random()}`);
    const acme = await createClient(`Acme ${Math.random()}`);
    const products = [
      await createProduct(`afk ${Math.random()}`, { clientId: squad.id }),
      await createProduct(`deploy ${Math.random()}`, { clientId: squad.id }),
      await createProduct(`shop ${Math.random()}`, { clientId: acme.id }),
    ];
    const live: Live[] = [];
    const doOn = async (productId: string, title: string, status: SessionStatus = "running", extra: Partial<Live> = {}) => {
      const t = await createTodo(productId, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      const s = await createSession("todo", t.id, "Do", "do");
      live.push({ ...liveOf(s, status), ...extra });
      return { todo: t, session: s };
    };
    const working = [];
    for (let i = 0; i < dos; i++) working.push(await doOn(products[i % 3].id, `Do ${i}`));
    // One the map hasn't read the identity of yet (adopted at boot).
    const adopted = opts.adopted ? await doOn(products[2].id, "Adopted", "running", { known: null }) : null;
    await doOn(products[0].id, "An idle Do", "idle");
    // A Do waiting on a stored card holds its slot, but isn't working.
    const asking = await doOn(products[0].id, "Asks you something");
    await deferQuestion({ productId: products[0].id, todoId: asking.todo.id, sessionId: asking.session.id, question: "Which?", options: [{ label: "A" }, { label: "B" }] });
    const answering = await doOn(products[1].id, "Answering", "running", { wokenByRoute: true });
    const lead = await createSession("product", products[0].id, "Commit review", "security_lead");
    live.push(liveOf(lead));
    const explore = await createSession("client", squad.id, "afk as a workshop");
    live.push(liveOf(explore, "compacting"));
    const verified = await createTodo(products[2].id, "Parked on its Verify", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, verified.id, true);
    const v = await createVerification({
      productId: products[2].id,
      todoId: verified.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
    const verify = await createSession("product", products[2].id, "Verify", "verify");
    await startVerification(v.id, verify.id);
    live.push(liveOf(verify));
    const land = async (productId: string, ref: string, sessionId: string | null) => {
      const l = await createLanding({ productId, repoName: "app", sessionId, ref, branch: "b", headSha: "a".repeat(40) });
      await updateLanding(l.id, { state: "running", step: "checking: suite" });
      running.push(l.id);
      return l;
    };
    const lander = await createTodo(products[1].id, "Landing on its own", BY_HUMAN);
    const landing = await land(products[1].id, lander.ref, null);
    const explorer = await createSession("product", products[2].id, "Explore the landing");
    const theirs = await land(products[2].id, explorer.ref!, explorer.id);
    return { squad, acme, products, live, s: { working, adopted, answering, lead, explore, verify, lander, landing, explorer, theirs } };
  }

  const endLandings = async () => {
    for (const l of running.splice(0)) await updateLanding(l, { state: "failed", result: { error: "done with it" } });
  };
  const rows = (r: WorkingRead) => r.cells.flatMap((c) => c.clients.flatMap((k) => k.sessions));
  const listed = (m: { statements: string[] }) => m.statements.map((t) => t.replace(/\s+/g, " ").slice(0, 100)).join("\n");

  it("reads the menu in the same statements for 1 working Do as for 20, across products, and no more than ten", async () => {
    const one = await board(1);
    const small = await countStatements(() => workingRead(one.live));
    await endLandings();
    const twenty = await board(20);
    const large = await countStatements(() => workingRead(twenty.live));
    expect(rows(small.value)).toHaveLength(1 + 6);
    expect(rows(large.value)).toHaveLength(20 + 6);
    expect(large.count, listed(large)).toBe(small.count);
    expect(small.count, listed(small)).toBeLessThanOrEqual(10);
  });

  it("reads the todos of the sessions the map hasn't read in one statement more, however many work", async () => {
    const plain = await board(1);
    const known = await countStatements(() => workingRead(plain.live));
    await endLandings();
    const one = await board(1, { adopted: true });
    const small = await countStatements(() => workingRead(one.live));
    await endLandings();
    const twenty = await board(20, { adopted: true });
    const large = await countStatements(() => workingRead(twenty.live));
    expect(rows(small.value).map((r) => r.title)).toContain("Adopted");
    expect(small.count, listed(small)).toBe(known.count + 1);
    expect(large.count, listed(large)).toBe(small.count);
  });

  it("answers as it did before it read in one pass (AFK-2177)", async () => {
    const b = await board(2, { adopted: true });
    const cell = (await localCell())!;
    const [afk, deploy, shop] = b.products;
    const doRow = (d: { todo: { ref: string; title: string }; session: { id: string } }, slot = true) => ({
      id: d.session.id,
      ref: d.todo.ref,
      title: d.todo.title,
      job: "Do",
      slot,
      href: `/sessions/${d.session.id}`,
    });
    expect(await workingRead(b.live)).toEqual({
      hub: false,
      cells: [
        {
          id: cell.id,
          name: cell.name,
          kind: "local",
          ceiling: 40,
          // Do 0, the idle Do and the asking Do on afk; Do 1 and the
          // landing on deploy; the adopted Do, the Verify and the
          // exploration's landing on shop. Not the Do only answering.
          doSlots: 8,
          clients: [
            {
              id: b.acme.id,
              name: b.acme.name,
              weight: 1,
              doSessions: 3,
              sessions: [
                doRow(b.s.adopted!),
                { id: b.s.verify.id, ref: b.s.verify.ref, title: "Verify", job: "Verify", slot: true, href: `/p/${shop.slug}/explorations?session=${b.s.verify.id}` },
                {
                  id: b.s.theirs.id,
                  ref: b.s.explorer.ref,
                  title: "Explore the landing",
                  job: "landing",
                  slot: true,
                  href: `/p/${shop.slug}/explorations?session=${b.s.explorer.id}`,
                },
              ],
            },
            {
              id: b.squad.id,
              name: b.squad.name,
              weight: 1,
              doSessions: 5,
              sessions: [
                doRow(b.s.working[0]),
                doRow(b.s.working[1]),
                { id: b.s.landing.id, ref: b.s.lander.ref, title: "Landing on its own", job: "landing", slot: true, href: `/activity?todo=${b.s.lander.ref}` },
                doRow(b.s.answering, false),
                {
                  id: b.s.lead.id,
                  ref: b.s.lead.ref,
                  title: "Commit review",
                  job: "Security lead",
                  slot: false,
                  href: `${roleHref(afk.slug, "security_lead")}?session=${b.s.lead.id}`,
                },
                { id: b.s.explore.id, ref: b.s.explore.ref, title: "afk as a workshop", job: "Exploration", slot: false, href: `/c/${b.squad.slug}/explorations?session=${b.s.explore.id}` },
              ],
            },
          ],
        },
      ],
    });
    expect(deploy.clientId).toBe(b.squad.id);
  });

  it("reads Overview's working sessions in the same statements for 1 as for 20, across products", async () => {
    const one = await board(1, { adopted: true });
    const small = await countStatements(() => workingSessions(one.live));
    const twenty = await board(20, { adopted: true });
    const large = await countStatements(() => workingSessions(twenty.live));
    expect(large.value.length - small.value.length).toBe(19);
    expect(large.count, large.statements.join("\n")).toBe(small.count);
  });
});
