import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { createEpic, setEpicAcceptance, setTodoEpic } from "@/lib/store/bound/epics";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, createProductRepo, getTodo, listTodosForProduct, setTodoAcceptance, setTodoIced, setTodoOnActivity, setTodoRest, setTodoWait, setWaitReading, setTodoReading, setTodoSurfacesOn, todoClosers, recordStartFailure, setTodoIncident, stampIncidentWait, setProductRole } from "@/lib/store/bound/products";
import { markWorkReviewed } from "@/lib/store/bound/reviews";
import { listPlacements, setPace, unplaceRow } from "@/lib/store/bound/roadmap";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState, updateTodo } from "@/lib/store/bound/todo-writes";
import { dayKey } from "@/lib/board-calendar";
import { epicKey } from "@/lib/order";
import { alone, clearOrders, queue, rowKeyOf } from "@/lib/order-testing";
import { sharedOrders } from "@/lib/order-read";
import { productStartsOf } from "@/lib/order-starts";
import { LOCAL_CELL_ID, setCellCeiling } from "@/lib/capacity";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import { addersOf, whoAdded } from "@/lib/need-adders-testing";
import { APART_LINE, sideDoorTools, todoWriteTools } from "./side-door";
import { standingWait } from "@/lib/incident-wait";
import { HIDDEN_TODO } from "@/lib/wait-loops";
import { bareRepoPath } from "@/lib/git-remote";
import { clientDocsTools, frontDoorTools } from "./surfaces";
import type { HarnessTool, TextTool } from "../harness-tool";

// afk's main, a stand-in for the git read (AFK-11130): one commit on it, answered only for afk's own bare copy.
const afkMain = vi.hoisted(() => ({ slug: "", sha: "b42c2dd0eef2a4a0a98e431514cfdb1b504043f2" }));
vi.mock("@/lib/install-decider", async (actual) => ({
  ...(await actual<typeof import("@/lib/install-decider")>()),
  readAfkMain: async (copy: { bare: string }) => (copy.bare === bareRepoPath(afkMain.slug, "afk") ? { bare: copy.bare, tip: afkMain.sha } : null),
  onAfkMain: async (_main: unknown, sha: string) => (afkMain.sha.startsWith(sha) ? { on: true, sha: afkMain.sha } : { on: false, resolved: false }),
  holdsCommit: async () => false,
}));

/**
 * The side door reads as well as it writes.
 *
 * `add_todo` has crossed products since it was written; reading never did,
 * and the asymmetry cost exactly what you would expect. AFK-143 was filed off
 * a client product's pass, where a session parking one product's todo behind two of a
 * sibling's said so out loud: "I can't read them — read_todo only reaches
 * this product's list, so I can confirm they exist and nothing else." It then
 * asked a human to type out what the two todos said.
 *
 * Every widening below is a call that used to throw. The writes that name one
 * todo widened after the reads (AFK-161), and the last block here holds them;
 * what stays home is the one write that names a whole list.
 */

/**
 * Let the clock past the millisecond a row is written at. A review's
 * outcome is credited to a wake by timestamp (AFK-296), and a test writes
 * both inside one tick of `strftime('%f')` where the sweep never does.
 */
const laterMs = () => new Promise((r) => setTimeout(r, 2));

// Every tool this file exercises returns prose; `read_asset`, the one that
// does not, has its own suite.
function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

/* Not async: a refusal throws synchronously, and wrapping it in a promise
   would turn every guard below into a silently passing test. */
function run(tools: HarnessTool[], name: string, args: object): Promise<string> | string {
  return tool(tools, name).run(args as never);
}

async function json(tools: HarnessTool[], name: string, args: object) {
  return JSON.parse(await run(tools, name, args));
}

let n = 0;

/**
 * Two products under one client, each with a todo — the shape AFK-143 was filed off: the list
 * you are working, and the sibling's list yours is parked behind.
 */
async function aPortfolio(inFlight?: (productId: string) => Set<string>) {
  const client = await createClient(`Acme${(n += 1)}`);
  const mine = await createProduct(`Mine ${n}`, { clientId: client.id });
  const sibling = await createProduct(`Sibling ${n}`, { clientId: client.id });
  return {
    mine,
    sibling,
    myTodo: await createTodo(mine.id, `Park behind couchdb${n}`, BY_HUMAN, "waiting on the tier"),
    theirTodo: await createTodo(sibling.id, `Settle couchdb${n}`, BY_HUMAN, "the tier structure"),
    tools: await productTools(mine.id, "some-session-id", undefined, { inFlight: inFlight && (async (id) => inFlight(id)) }),
    /* The front door and a client session: no product of their own, so
       `product_id` is required rather than defaulted — the same thing
       `add_todo` asks of them. */
    doorless: sideDoorTools(),
    term: `couchdb${n}`,
  };
}

/* AFK-8927: eval Dos closed on close_todo alone, and "or nowhere" let the
   why go unwritten; a session closing its own todo is told to write its
   closing body first, and no surface is told the body is optional. */
describe("close_todo's description and the closing body", () => {
  const described = (onClosed?: () => void) => todoWriteTools(undefined, onClosed).find((t) => t.name === "close_todo")!.description;
  it("never says the why may go nowhere", () => {
    for (const text of [described(), described(() => {})]) {
      expect(text).toContain("The why goes in the body (update_todo); the outcome only records which of the two it was.");
      expect(text).not.toContain("or nowhere");
    }
  });
  it("tells only a session closing its own todo to write its closing body before the call", () => {
    const rule = "write its closing body (update_todo or edit_todo) before it, every time, since this call carries none";
    expect(described(() => {})).toContain(rule);
    expect(described()).not.toContain(rule);
  });
});

describe("read_todo reaches a ref wherever it was filed", () => {
  // AFK-10914: a Do parked on its own sandbox copy reads it in its parked line, beside the copy's place in the queue.
  it("names a Do's wait on its own sandbox copy and the copy's place in the queue in its parked line", async () => {
    const { myTodo, tools } = await aPortfolio();
    await setTodoOnActivity(BY_PLATFORM, myTodo.id, true);
    await setTodoWait(BY_PLATFORM, myTodo.id, { on: { kind: "copy", group: "afk-tw-acme-1-kind", name: "kind", state: "queued", place: 2 }, why: "parked by afk after an hour of waiting" });
    expect((await json(tools, "read_todo", { todo_id: myTodo.ref })).parked).toEqual({ on: "a kind copy, 2nd in the sandbox's queue", kind: "copy", why: "parked by afk after an hour of waiting" });
  });

  it("reads a sibling product's todo, where it used to refuse it", async () => {
    const { theirTodo, tools } = await aPortfolio();
    const read = await json(tools, "read_todo", { todo_id: theirTodo.ref });
    expect(read.ref).toBe(theirTodo.ref);
    expect(read.body).toBe("the tier structure");
  });

  /* Two products can share a client's prefix, so a ref does not
     name a product — and a foreign todo that read like one of your own is the
     confusion this whole widening has to not introduce. */
  it("names the product a foreign todo is on", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio();
    expect((await json(tools, "read_todo", { todo_id: theirTodo.ref })).product).toBe(
      sibling.name,
    );
  });

  /* Absent rather than named: the row on your own list is the common one, and
     a reader sees only what is true of it. */
  it("says nothing about the product on a todo of your own", async () => {
    const { myTodo, tools } = await aPortfolio();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty(
      "product",
    );
  });

  /* What afk read a todo's proof waits for (AFK-3166) was the schedule's
     alone until AFK-3406: what a person sees, an agent reading with them
     reads too. */
  it("returns what the schedule takes of a todo's proof waits, none where it read no such wait, and nothing before a read", async () => {
    const { myTodo, theirTodo, sibling, tools } = await aPortfolio();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("proofWaits");
    await setWaitReading(myTodo.id, { anchor: { kind: "install" }, windowHours: 24, event: null, provesAfter: ["AFK-1"] }, "sonnet");
    expect((await json(tools, "read_todo", { todo_id: myTodo.ref })).proofWaits).toEqual({
      anchor: null,
      windowHours: null,
      event: null,
      provesAfter: ["AFK-1"],
    });
    await setWaitReading(theirTodo.id, { anchor: null, windowHours: null, event: null, provesAfter: [] }, "sonnet");
    expect((await json(tools, "read_todo", { todo_id: theirTodo.ref })).proofWaits).toBe("none");
    expect(sibling).toBeTruthy();
  });

  it("still refuses a ref that is on no list at all", async () => {
    const { tools } = await aPortfolio();
    await expect(async () => run(tools, "read_todo", { todo_id: "NOPE-9999" })).rejects.toThrow(/no todo/);
  });

  /* AFK-174. A ref may name the exploration that drew a piece of work, and
     whoever holds one was handed it as the work's name — so it reads as what
     it is, never as a missing todo. */
  it("says what an exploration's ref names: where, what it made and what it filed", async () => {
    const { mine, sibling, tools } = await aPortfolio();
    const exploration = await createSession("product", mine.id, "Why explorations feel square");
    const agent = { creator: "agent" as const, sessionId: exploration.id };
    const here = await createTodo(mine.id, "A ref on every exploration", agent);
    const there = await createTodo(sibling.id, "Presence by yield", agent);
    const epic = await createEpic({
      productId: sibling.id,
      title: "Containers",
      creatorSessionId: exploration.id,
    });

    const read = await json(tools, "read_todo", { todo_id: exploration.ref!.toLowerCase() });
    expect(read).toMatchObject({
      ref: exploration.ref,
      names: "exploration",
      sessionId: exploration.id,
      title: "Why explorations feel square",
      product: mine.name,
      epics: [{ ref: epic.ref, product: sibling.name, title: "Containers" }],
      filed: [
        { ref: here.ref, title: here.title, state: "open" },
        { ref: there.ref, product: sibling.name },
      ],
    });
    // Its own product's todo names no product, as a todo read never does.
    expect(read.filed[0]).not.toHaveProperty("product");
  });

  /* AFK-178: what came of the questions its todos' Do sessions put to it
     first — said once there is anything to say, and counting only its own. */
  it("counts what an exploration answered, forwarded and had overridden", async () => {
    const { mine, tools } = await aPortfolio();
    const exploration = await createSession("product", mine.id, "A plan");
    const filed = await createTodo(mine.id, "Route the cards", { creator: "agent", sessionId: exploration.id });
    expect(await json(tools, "read_todo", { todo_id: exploration.ref! })).not.toHaveProperty("routing");

    const doSession = await createSession("todo", filed.id, "Do");
    const from = { origin: exploration.ref, originSessionId: exploration.id };
    await appendSessionEvent(doSession.id, "origin_answered", { ...from, question: { question: "a" }, answer: "x" });
    await appendSessionEvent(doSession.id, "origin_answered", { ...from, question: { question: "b" }, answer: "y" });
    await appendSessionEvent(doSession.id, "answer_overridden", { ...from, question: "b", answer: "z" });
    await appendSessionEvent(doSession.id, "origin_forwarded", { ...from, questions: ["c", "d"] });
    await appendSessionEvent(doSession.id, "origin_answered", {
      origin: "AFK-1",
      originSessionId: "someone-else",
      question: { question: "e" },
      answer: "w",
    });

    expect((await json(tools, "read_todo", { todo_id: exploration.ref! })).routing).toEqual({
      answered: 2,
      forwarded: 2,
      overridden: 1,
    });
  });

  /* AFK-296: the loose ends adr/0035 routes the same way are counted apart
     from the questions about the work, off the same events in the same pass.
     Disjoint, so the two added together are everything that was routed. */
  it("counts loose ends apart from questions, by what the origin did with each", async () => {
    const { mine, tools } = await aPortfolio();
    const exploration = await createSession("product", mine.id, "A plan");
    const filed = await createTodo(mine.id, "Route the findings", {
      creator: "agent",
      sessionId: exploration.id,
    });
    const doSession = await createSession("todo", filed.id, "Do");
    const from = { origin: exploration.ref, originSessionId: exploration.id };
    const finding = (q: string) => ({ question: q, loose_end: true });
    // A question about the work, answered.
    await appendSessionEvent(doSession.id, "origin_answered", {
      ...from,
      question: { question: "a" },
      answer: "x",
    });
    // A finding it said already had a home, and one it took over.
    await appendSessionEvent(doSession.id, "origin_answered", {
      ...from,
      question: finding("b"),
      answer: "AFK-9's part",
    });
    await appendSessionEvent(doSession.id, "origin_answered", {
      ...from,
      question: finding("c"),
      answer: "mine now",
      mine: true,
    });
    // One forward carrying both kinds: two questions, one of them a finding.
    await appendSessionEvent(doSession.id, "origin_forwarded", {
      ...from,
      questions: ["d", "e"],
      looseEnds: 1,
    });

    const read = await json(tools, "read_todo", { todo_id: exploration.ref! });
    expect(read.routing).toEqual({ answered: 1, forwarded: 1, overridden: 0 });
    expect(read.looseEnds).toEqual({ homed: 1, taken: 1, forwarded: 1 });
  });

  /* AFK-339: the opposite direction from `routing` — what came of this
     todo's own outbound questions, once a role has picked one up — kept as
     its own sibling field rather than folded into `routing`, since adr/0022
     and adr/0035 assert that `routing` plus `looseEnds` sums to everything
     routed, an identity a third tally under `routing` would quietly break. */
  it("counts a todo's own outbound routing, by role, apart from `routing`", async () => {
    const { mine, tools } = await aPortfolio();
    const asked = await createTodo(mine.id, "Something to ask about", BY_HUMAN);
    expect(await json(tools, "read_todo", { todo_id: asked.ref })).not.toHaveProperty("roleRouting");

    const ux = await createSession("product", mine.id, "UX manager", "ux_manager");
    const doSession = await createSession("todo", asked.id, "Do");
    const from = { origin: ux.ref, originSessionId: ux.id };
    await appendSessionEvent(doSession.id, "origin_answered", { ...from, question: { question: "a" }, answer: "x" });
    await appendSessionEvent(doSession.id, "origin_forwarded", { ...from, questions: ["b"] });
    await appendSessionEvent(doSession.id, "answer_overridden", { ...from, question: "a", answer: "y" });
    // An ordinary origin's own answer is not a role's, and stays out of this.
    await appendSessionEvent(doSession.id, "origin_answered", {
      origin: "AFK-1",
      originSessionId: "some-exploration",
      question: { question: "c" },
      answer: "z",
    });

    const read = await json(tools, "read_todo", { todo_id: asked.ref });
    expect(read.roleRouting).toEqual({ ux_manager: { answered: 1, forwarded: 1, overridden: 1 } });
    expect(read).not.toHaveProperty("routing");
    expect(read).not.toHaveProperty("roleLooseEnds");
  });

  /* AFK-364: the loose ends AFK-343 routes to the product manager, counted
     beside `roleRouting` and never in it — the same split `looseEnds` keeps
     from `routing`, so the two added together are everything a role was
     sent. */
  it("counts the loose ends a todo put to a role apart from its questions", async () => {
    const { mine, tools } = await aPortfolio();
    const asked = await createTodo(mine.id, "Something found on the way", BY_HUMAN);
    const pm = await createSession("product", mine.id, "Product manager", "product_manager");
    const doSession = await createSession("todo", asked.id, "Do");
    const from = { origin: pm.ref, originSessionId: pm.id };
    const finding = (q: string) => ({ question: q, loose_end: true });
    await appendSessionEvent(doSession.id, "origin_answered", { ...from, question: { question: "a" }, answer: "x" });
    await appendSessionEvent(doSession.id, "origin_answered", { ...from, question: finding("b"), answer: "AFK-9's part" });
    await appendSessionEvent(doSession.id, "origin_answered", {
      ...from,
      question: finding("c"),
      answer: "mine now",
      mine: true,
    });
    // One forward carrying both kinds: three questions, two of them findings.
    await appendSessionEvent(doSession.id, "origin_forwarded", { ...from, questions: ["d", "e", "f"], looseEnds: 2 });
    // An ordinary origin's finding is its own count's, not a role's.
    await appendSessionEvent(doSession.id, "origin_answered", {
      origin: "AFK-1",
      originSessionId: "some-exploration",
      question: finding("g"),
      answer: "AFK-2",
    });

    const read = await json(tools, "read_todo", { todo_id: asked.ref });
    expect(read.roleRouting).toEqual({ product_manager: { answered: 1, forwarded: 1, overridden: 0 } });
    expect(read.roleLooseEnds).toEqual({ product_manager: { homed: 1, taken: 1, forwarded: 2 } });
  });

  /* Each is absent until it has something to say, the way `routing` has been
     since AFK-178 — a zeroed object would read as a measurement that came
     back empty, where the truth is that nothing was routed. */
  it("says neither count on an origin nothing has been routed to", async () => {
    const { mine, tools } = await aPortfolio();
    const exploration = await createSession("product", mine.id, "A plan");
    const read = await json(tools, "read_todo", { todo_id: exploration.ref! });
    expect(read).not.toHaveProperty("routing");
    expect(read).not.toHaveProperty("looseEnds");
  });

  /* AFK-249: a Do or Chat that filed a todo is asked too, and its todo's ref
     is the name it is asked under — so the count is said there, summed over
     every session ever on that todo. */
  it("counts what a todo's sessions answered as origins", async () => {
    const { mine, tools } = await aPortfolio();
    const origin = await createTodo(mine.id, "Where the defect was found", { creator: "human" });
    const first = await createSession("todo", origin.id, "Do");
    const second = await createSession("todo", origin.id, "Chat");
    expect(await json(tools, "read_todo", { todo_id: origin.ref })).not.toHaveProperty("routing");

    const byFirst = await createTodo(mine.id, "The defect", { creator: "agent", sessionId: first.id });
    const bySecond = await createTodo(mine.id, "Another", { creator: "agent", sessionId: second.id });
    const doFirst = await createSession("todo", byFirst.id, "Do");
    const doSecond = await createSession("todo", bySecond.id, "Do");
    await appendSessionEvent(doFirst.id, "origin_answered", {
      origin: origin.ref,
      originSessionId: first.id,
      question: { question: "a" },
      answer: "x",
    });
    await appendSessionEvent(doSecond.id, "origin_forwarded", {
      origin: origin.ref,
      originSessionId: second.id,
      questions: ["b"],
    });

    expect((await json(tools, "read_todo", { todo_id: origin.ref })).routing).toEqual({
      answered: 1,
      forwarded: 1,
      overridden: 0,
    });
    const filed = await json(tools, "read_todo", { todo_id: byFirst.ref });
    expect(filed).not.toHaveProperty("routing");
    // Named by the todo it was on, having no ref of its own.
    expect(filed.filedBy).toEqual({ todo: origin.ref, sessionId: first.id, title: "Do" });
  });

  /* AFK-179. The other direction: a todo names the exploration that filed it,
     with the plan it owns, so a Do reaches its plan whether or not the body
     links it — and an exploration born before refs is reachable too, by the
     documents it carries rather than by a ref it does not have. */
  it("names the session that filed a todo", async () => {
    const { mine, tools } = await aPortfolio();
    const exploration = await createSession("product", mine.id, "Explorations as containers");
    const filed = await createTodo(mine.id, "A ref on every exploration", {
      creator: "agent",
      sessionId: exploration.id,
    });

    expect((await json(tools, "read_todo", { todo_id: filed.ref })).filedBy).toEqual({
      ref: exploration.ref,
      sessionId: exploration.id,
      title: "Explorations as containers",
    });
  });

  /* AFK-2547. A role's todo says which role, since whichever of its sessions
     is live answers; a Verify's says it answers nothing, since its questions
     go past it (AFK-1892), and names the tech lead that hears them in its
     place where that role is on (AFK-11253). */
  it("names a role filer by its role, and says a Verify filer's questions go to the tech lead", async () => {
    const { mine, tools } = await aPortfolio();
    const lead = await createSession("product", mine.id, "Delivery lead", "delivery_lead");
    const byLead = await createTodo(mine.id, "Order upkeep", { creator: "agent", sessionId: lead.id });
    const verify = await createSession("product", mine.id, "Verify", "verify");
    const byVerify = await createTodo(mine.id, "Fix the failed range", { creator: "agent", sessionId: verify.id });

    const leadFiled = (await json(tools, "read_todo", { todo_id: byLead.ref })).filedBy;
    expect(leadFiled).toMatchObject({ sessionId: lead.id, role: "delivery lead" });
    expect(leadFiled).not.toHaveProperty("answersNothing");
    const verifyFiled = (await json(tools, "read_todo", { todo_id: byVerify.ref })).filedBy;
    expect(verifyFiled).toMatchObject({ sessionId: verify.id, answersNothing: true });
    expect(verifyFiled).not.toHaveProperty("role");
    expect(verifyFiled).not.toHaveProperty("questionsTo");
    await setProductRole(mine.id, "tech_lead", true);
    expect((await json(tools, "read_todo", { todo_id: byVerify.ref })).filedBy).toMatchObject({ answersNothing: true, questionsTo: "tech lead" });
    const desc = tool(tools, "read_todo").description;
    expect(desc).toContain("whichever of its sessions is live answers them");
    expect(desc).toContain("`questionsTo` names the role that hears them in its place where that role is on (\"tech lead\" for a Verify)");
    expect(desc).toContain("they go to the role their kind names, the product manager where that role is off, or the user");
  });

  /* AFK-11253: a Do that found the work answers its Do's questions whether
     or not its own todo is open, as routeToOrigin reads it (`answersAsFiler`):
     AFK-4681's closed-filer skip is gone. */
  it("says nothing of a Do filer answering nothing, before or after its own todo closes", async () => {
    const { mine, tools } = await aPortfolio();
    const own = await createTodo(mine.id, "Where the stage was found", BY_HUMAN);
    const finder = await createSession("todo", own.id, "Do", "do");
    const found = await createTodo(mine.id, "The stuck stage", { creator: "agent", sessionId: finder.id });

    expect((await json(tools, "read_todo", { todo_id: found.ref })).filedBy).not.toHaveProperty("answersNothing");
    await setTodoState(BY_PLATFORM, own.id, "closed", "done");
    const filed = (await json(tools, "read_todo", { todo_id: found.ref })).filedBy;
    expect(filed).toMatchObject({ todo: own.ref });
    expect(filed).not.toHaveProperty("answersNothing");
    const desc = tool(tools, "read_todo").description;
    expect(desc).toContain("bar one marked `kind: ops`, which goes to the ops manager first");
    expect(desc).toContain("A Do or Chat that filed it hears them whether or not its own todo has since closed.");
  });

  /* A human's todo names nobody: absent rather than empty. */
  it("names no filer on a human's todo", async () => {
    const { myTodo, tools } = await aPortfolio();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("filedBy");
  });

  /* A part of afk filed it (AFK-3213): named, with no session to ask. */
  it("names the part of afk that filed a todo, and no filer on a sessionless row from before", async () => {
    const { mine, tools } = await aPortfolio();
    const byLander = await createTodo(mine.id, "memo.test.ts › reads once passes only on a retry", { creator: "agent", part: "lander" });
    const legacy = await createTodo(mine.id, "An agent's todo from before", { creator: "agent" });
    expect((await json(tools, "read_todo", { todo_id: byLander.ref })).filedBy).toEqual({ part: "the lander" });
    expect(await json(tools, "read_todo", { todo_id: legacy.ref })).not.toHaveProperty("filedBy");
  });

  /* Nothing else on the todo surface takes one, and the refusal says why
     rather than claiming the ref is not there. */
  it("refuses to write a todo through an exploration's ref, saying what it is", async () => {
    const { mine, tools } = await aPortfolio();
    const { ref } = await createSession("product", mine.id, "a question");
    await expect(async () => run(tools, "update_todo", { todo_id: ref, title: "x" })).rejects.toThrow(
      /is an exploration, not a todo/,
    );
  });

  /* AFK-2547. A standing role's ref names its role, never "an exploration",
     on the read and in the refusal alike. */
  it("says a role's ref names that role, on read_todo and in a refusal", async () => {
    const { mine, tools } = await aPortfolio();
    const lead = await createSession("product", mine.id, "Delivery lead", "delivery_lead");
    expect(await json(tools, "read_todo", { todo_id: lead.ref! })).toMatchObject({
      ref: lead.ref,
      names: "role",
      role: "delivery lead",
      sessionId: lead.id,
    });
    await expect(async () => run(tools, "update_todo", { todo_id: lead.ref!, title: "x" })).rejects.toThrow(
      /is the delivery lead's session, not a todo/,
    );
  });

  /* With no own product every todo is foreign, so every one names its list. */
  it("names the product on every read, from a surface with no list of its own", async () => {
    const { mine, myTodo, doorless } = await aPortfolio();
    expect((await json(doorless, "read_todo", { todo_id: myTodo.ref })).product).toBe(mine.name);
  });
});

describe("what a person sees of afk's readings, an agent reads too (AFK-3406)", () => {
  const sized = async (id: string, size: "S" | "M" | "L" | "XL") =>
    await setTodoReading(id, { kind: "feature", size, landsCode: true, reason: null, model: "sonnet" });

  it("read_todo, list_todos and search_todos carry afk's size, and leave it off a todo afk hasn't read", async () => {
    const { myTodo, theirTodo, sibling, tools, term } = await aPortfolio();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("size");
    await sized(myTodo.id, "M");
    expect((await json(tools, "read_todo", { todo_id: myTodo.ref })).size).toBe("M");
    expect((await json(tools, "list_todos", {})).open[0].size).toBe("M");
    expect((await json(tools, "search_todos", { query: term }))[0].size).toBe("M");
    expect((await json(tools, "list_todos", { product_id: sibling.id })).open[0]).not.toHaveProperty("size");
    expect(theirTodo).toBeTruthy();
  });

  it("words size as afk's estimate for the schedule in every todo read's description, never a budget or a time limit", async () => {
    const { tools } = await aPortfolio();
    for (const name of ["read_todo", "list_todos", "search_todos"]) {
      expect(tool(tools, name).description).toMatch(/afk's estimate for the schedule, read from the todo's text/);
      expect(tool(tools, name).description).toMatch(/never a budget or a time limit/);
    }
  });

  it("read_todo carries the dates Backlog and the Roadmap show for a todo in the order, from their reading, and none once it is on Activity or closed", async () => {
    await clearOrders();
    const { mine, myTodo, tools } = await aPortfolio();
    await setPace(mine.id, 500);
    await queue([myTodo.id]);
    // A cell with room, so the schedule starts it at all; the suite's own is 0.
    await setCellCeiling(LOCAL_CELL_ID, 2);
    const [{ schedule }, view] = await (async () => {
      // One instant for both reads, so they share one reading: `sharedOrders`
      // keeps it in 10 s buckets, and under the lander's load the two fell
      // either side of an edge, a minute apart (AFK-5317).
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const read = await json(tools, "read_todo", { todo_id: myTodo.ref });
        const orders = await sharedOrders();
        return [read, await productStartsOf(orders.byProduct.get(mine.id)!, orders)] as const;
      } finally {
        vi.useRealTimers();
        await setCellCeiling(LOCAL_CELL_ID, 0);
      }
    })();
    expect(schedule.startsAt).toBe(view.starts[myTodo.ref]);
    expect(schedule.startsAt).not.toBeNull();
    expect(Date.parse(schedule.endsAt)).toBeGreaterThan(Date.parse(schedule.startsAt));
    expect(schedule.next).toBe(view.next === myTodo.ref);
    await setTodoOnActivity(BY_PLATFORM, myTodo.id, true);
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("schedule");
    await setTodoOnActivity(BY_PLATFORM, myTodo.id, false);
    await setTodoState(BY_PLATFORM, myTodo.id, "closed", "done");
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("schedule");
  });

  it("read_todo carries no dates for a todo outside the order", async () => {
    await clearOrders();
    const { myTodo, tools } = await aPortfolio();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("schedule");
  });
});

describe("list_todos takes a product id", () => {
  it("lists this session's own product when none is named, and names no product", async () => {
    const { myTodo, tools } = await aPortfolio();
    const own = await json(tools, "list_todos", {});
    expect(own.open.map((t: { ref: string }) => t.ref)).toEqual([myTodo.ref]);
    expect(own).not.toHaveProperty("product");
  });

  it("lists a sibling's, named once at the top rather than on every row", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio();
    const borrowed = await json(tools, "list_todos", { product_id: sibling.id });
    expect(borrowed.product).toBe(sibling.name);
    expect(borrowed.open).toEqual([{ ref: theirTodo.ref, id: theirTodo.id, title: theirTodo.title }]);
  });

  /* The in-flight marker is resolved for the list being read, not for the
     session's own product. Answering a foreign list from the session's own
     would mark nothing on it, and "nothing live here" is a quietly wrong
     marker rather than a missing one. */
  it("marks what is in flight on the list it was asked for", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio((productId) =>
      productId === sibling.id ? new Set([theirTodo.id]) : new Set(),
    );
    const borrowed = await json(tools, "list_todos", { product_id: sibling.id });
    expect(borrowed.open[0].inFlight).toBe(true);
    expect((await json(tools, "list_todos", {})).open[0]).not.toHaveProperty("inFlight");
  });

  it("counts a sibling's closed todos like anyone else's", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio();
    await setTodoState(BY_PLATFORM, theirTodo.id, "closed", "done");
    const borrowed = await json(tools, "list_todos", { product_id: sibling.id });
    expect(borrowed.open).toEqual([]);
    expect(borrowed.closedCount).toBe(1);
  });

  it("refuses a product id that names nothing", async () => {
    const { tools } = await aPortfolio();
    await expect(async () => run(tools, "list_todos", { product_id: "not-a-product" })).rejects.toThrow(
      /call list_products/,
    );
  });

  /* Required rather than defaulted where there is no own list, and the schema
     is where that has to be said: it is what an agent is handed, and what
     both servers validate against before the body ever runs. */
  it("requires the product id on a surface with no list of its own", async () => {
    const { tools, doorless } = await aPortfolio();
    const accepts = (t: HarnessTool) => z.object(t.schema).safeParse({}).success;
    expect(accepts(tool(doorless, "list_todos"))).toBe(false);
    expect(accepts(tool(tools, "list_todos"))).toBe(true);
  });
});

describe("search_todos, one list or every list", () => {
  it("searches this session's own by default", async () => {
    const { myTodo, tools, term } = await aPortfolio();
    const hits = await json(tools, "search_todos", { query: term });
    expect(hits.map((h: { ref: string }) => h.ref)).toEqual([myTodo.ref]);
  });

  it("narrows to a named product, naming it on the hit", async () => {
    const { sibling, theirTodo, tools, term } = await aPortfolio();
    const hits = await json(tools, "search_todos", { query: term, product_id: sibling.id });
    expect(hits.map((h: { ref: string }) => h.ref)).toEqual([theirTodo.ref]);
    expect(hits[0].product).toBe(sibling.name);
  });

  /* The question a product_id cannot ask: has anyone, anywhere, already filed
     this? Named per row here rather than once at the top, because one page
     now carries several products' lists mixed together. */
  it("reaches every list with everywhere, marking only the foreign hits", async () => {
    const { sibling, myTodo, theirTodo, tools, term } = await aPortfolio();
    const hits = await json(tools, "search_todos", { query: term, everywhere: true });
    const byRef = new Map(hits.map((h: { ref: string }) => [h.ref, h]));
    expect(byRef.has(myTodo.ref) && byRef.has(theirTodo.ref)).toBe(true);
    expect(byRef.get(myTodo.ref)).not.toHaveProperty("product");
    expect((byRef.get(theirTodo.ref) as { product: string }).product).toBe(sibling.name);
  });

  it("refuses everywhere and a product id together, as search_docs does", async () => {
    const { sibling, tools, term } = await aPortfolio();
    await expect(async () =>
      run(tools, "search_todos", { query: term, product_id: sibling.id, everywhere: true }),
    ).rejects.toThrow(/everywhere already searches every list/);
  });

  it("asks a surface with no list of its own to say which list it means", async () => {
    const { doorless, term } = await aPortfolio();
    await expect(async () => run(doorless, "search_todos", { query: term })).rejects.toThrow(
      /no list of its own/,
    );
  });
});

/*
 * The writes, widened after the reads. AFK-143 left them home on the argument
 * that no cross-product todo write had ever been wanted and refused; AFK-161
 * was one — an exploration asked to fold a finding into a todo on another
 * product could read it in full and amend none of it, and handed the
 * paragraph to a human to paste. So every write that names one todo reaches
 * it wherever it was filed, and says which list it landed on.
 */
describe("the writes reach a todo wherever it was filed", () => {
  it("rewrites a sibling's todo, naming the product it is on", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio();
    const written = await json(tools, "update_todo", { todo_id: theirTodo.ref, title: "Retitled" });
    expect(written.product).toBe(sibling.name);
    expect((await getTodo(theirTodo.id))!.title).toBe("Retitled");
  });

  /* By id as well as by ref: the cited case failed both ways. */
  it("edits a sibling's body by id, naming the product it is on", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio();
    const written = await json(tools, "edit_todo", {
      todo_id: theirTodo.id,
      old_string: "tier",
      new_string: "flag",
    });
    expect(written.product).toBe(sibling.name);
    expect((await getTodo(theirTodo.id))!.body).toBe("the flag structure");
  });

  it("closes a sibling's todo, naming the product it is on", async () => {
    const { sibling, theirTodo, tools } = await aPortfolio();
    expect(
      await json(tools, "close_todo", { todo_id: theirTodo.ref, outcome: "wont_do" }),
    ).toMatchObject({ product: sibling.name, state: "closed", outcome: "wont_do" });
  });

  it("records the closing session on what it closes, for the Inbox's History (AFK-790)", async () => {
    const product = await createProduct("Closed by whom");
    const todo = await createTodo(product.id, "An ask a session closes", BY_HUMAN);
    const session = await createSession("product", product.id, "Ops manager", "ops_manager");
    await json(sideDoorTools(product.id, session.id), "close_todo", { todo_id: todo.ref });
    expect((await todoClosers([todo.id])).get(todo.id)).toBe(session.id);
  });

  it("says nothing about the product on a write to your own", async () => {
    const { myTodo, tools } = await aPortfolio();
    expect(
      await json(tools, "update_todo", { todo_id: myTodo.ref, body: "rewritten" }),
    ).not.toHaveProperty("product");
  });

  it("still refuses a ref that is on no list at all", async () => {
    const { tools } = await aPortfolio();
    await expect(async () =>
      run(tools, "edit_todo", { todo_id: "NOPE-9999", old_string: "a", new_string: "b" }),
    ).rejects.toThrow(/no todo/);
  });

  /* The front door and a client session had no todo writes at all. */
  it("amends from a surface with no list of its own, naming the product", async () => {
    const { mine, myTodo, doorless } = await aPortfolio();
    const written = await json(doorless, "edit_todo", {
      todo_id: myTodo.ref,
      old_string: "waiting",
      new_string: "no longer waiting",
    });
    expect(written.product).toBe(mine.name);
    expect((await getTodo(myTodo.id))!.body).toBe("no longer waiting on the tier");
  });

  /* Ordering is triage, and no surface offers it to a session (AFK-200). */
  it("offers no reorder_todos on any surface", async () => {
    const { tools, doorless } = await aPortfolio();
    expect(tools.map((t) => t.name)).not.toContain("reorder_todos");
    expect(doorless.map((t) => t.name)).not.toContain("reorder_todos");
  });

  /* The write that crossed first, before any of these. */
  it("still files onto a sibling's list", async () => {
    const { sibling, tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", {
      title: "Found while passing through",
      product_id: sibling.id,
    });
    expect(filed.product).toBe(sibling.name);
  });
});

/**
 * Scheduling through the tools (AFK-153). The point of a scheduled todo is
 * that it is not next, and "the top of list_todos" is how a session picks up
 * work — so the listing is where this has to hold, not only the board.
 */
/*
 * AFK-201. An iced todo is not next either, so list_todos sets it apart,
 * newest filed first as open is (AFK-2910); read_todo says when it was iced.
 */
describe("an iced todo", () => {
  it("is listed apart from open, newest filed first, and read with its mark", async () => {
    const { tools, sibling } = await aPortfolio();
    expect(await json(tools, "list_todos", { product_id: sibling.id })).not.toHaveProperty("iced");
    const lower = await createTodo(sibling.id, "Lower", BY_HUMAN);
    const upper = await createTodo(sibling.id, "Upper", BY_HUMAN);
    await setTodoIced(BY_PLATFORM, lower.id, true);
    const iced = (await setTodoIced(BY_PLATFORM, upper.id, true))!;
    const listing = await json(tools, "list_todos", { product_id: sibling.id });
    const refs = (rows: { ref: string }[]) => rows.map((row) => row.ref);
    expect(refs(listing.open)).not.toContain(upper.ref);
    expect(refs(listing.iced)).toEqual([upper.ref, lower.ref]);
    expect(listing.iced[0].icedAt).toBe(iced.icedAt);
    expect((await json(tools, "read_todo", { todo_id: upper.ref })).icedAt).toBe(iced.icedAt);
    expect(await json(tools, "read_todo", { todo_id: lower.ref })).toHaveProperty("icedAt");
  });
});

/* AFK-2910. list_todos reads newest filed first, as the Todos tab does, whatever starts first. */
describe("list_todos' order", () => {
  it("lists open todos newest filed first, and keeps a reopened one in its filing place", async () => {
    const { tools, sibling } = await aPortfolio();
    const first = await createTodo(sibling.id, "First", BY_HUMAN);
    const second = await createTodo(sibling.id, "Second", BY_HUMAN);
    const third = await createTodo(sibling.id, "Third", BY_HUMAN);
    const mine = new Set([first.ref, second.ref, third.ref]);
    const open = async () =>
      (await json(tools, "list_todos", { product_id: sibling.id })).open.map((row: { ref: string }) => row.ref).filter((ref: string) => mine.has(ref));
    expect(await open()).toEqual([third.ref, second.ref, first.ref]);
    await setTodoState(BY_PLATFORM, first.id, "closed");
    await setTodoState(BY_PLATFORM, first.id, "open");
    expect(await open()).toEqual([third.ref, second.ref, first.ref]);
  });
});

describe("a todo scheduled for a later day", () => {
  it("is filed with its day, and list_todos names it apart from open", async () => {
    const { tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", {
      title: "Renew the APNs certificate",
      surfaces_on: "2999-08-11",
    });
    expect(filed.surfacesOn).toBe("2999-08-11");
    const listing = await json(tools, "list_todos", {});
    expect(listing.open.map((row: { ref: string }) => row.ref)).not.toContain(filed.ref);
    expect(listing.scheduled).toEqual([
      { ref: filed.ref, id: filed.id, title: "Renew the APNs certificate", surfacesOn: "2999-08-11" },
    ]);
  });

  it("lists soonest first, and leaves `scheduled` out of a list with none", async () => {
    const { tools, sibling } = await aPortfolio();
    expect(await json(tools, "list_todos", {})).not.toHaveProperty("scheduled");
    const later = await createTodo(sibling.id, "Later", BY_HUMAN, "", "2999-12-01");
    const sooner = await createTodo(sibling.id, "Sooner", BY_HUMAN, "", "2999-01-01");
    const listing = await json(tools, "list_todos", { product_id: sibling.id });
    expect(listing.scheduled.map((row: { ref: string }) => row.ref)).toEqual([sooner.ref, later.ref]);
  });

  it("refuses today, the past, and what is not a day", async () => {
    const { tools } = await aPortfolio();
    // Today on the board's calendar, as the tool reads it, never the process's zone (AFK-8927).
    const day = dayKey(new Date());
    await expect(async () => run(tools, "add_todo", { title: "Today", surfaces_on: day })).rejects.toThrow(
      /not after today/,
    );
    await expect(async () => run(tools, "add_todo", { title: "Past", surfaces_on: "2020-01-01" })).rejects.toThrow(
      /not after today/,
    );
    await expect(async () => run(tools, "add_todo", { title: "Not a day", surfaces_on: "2999-02-30" })).rejects.toThrow(
      /not a day/,
    );
  });

  it("is scheduled, rescheduled and surfaced by update_todo, on any list", async () => {
    const { theirTodo, tools } = await aPortfolio();
    const scheduled = await json(tools, "update_todo", {
      todo_id: theirTodo.ref,
      surfaces_on: "2999-03-01",
    });
    expect(scheduled.surfacesOn).toBe("2999-03-01");
    expect((await json(tools, "read_todo", { todo_id: theirTodo.ref })).surfacesOn).toBe(
      "2999-03-01",
    );
    const surfaced = await json(tools, "update_todo", { todo_id: theirTodo.ref, surfaces_on: null });
    expect(surfaced).not.toHaveProperty("surfacesOn");
    expect((await getTodo(theirTodo.id))!.surfacesOn).toBeNull();
  });

  /* Every refusal before any write: a bad schedule never leaves the words
     changed and the day not. */
  it("refuses to schedule a closed todo, and writes nothing", async () => {
    const { myTodo, tools } = await aPortfolio();
    await setTodoState(BY_PLATFORM, myTodo.id, "closed");
    await expect(async () =>
      run(tools, "update_todo", { todo_id: myTodo.ref, title: "Changed", surfaces_on: "2999-01-01" }),
    ).rejects.toThrow(/closed/);
    expect((await getTodo(myTodo.id))!.title).toBe(myTodo.title);
  });

  /* A schedule is for a todo nobody is on (AFK-417): a client Do scheduled
     its own todo and sat live beside a scheduled card with no way out. */
  it("refuses the calling Do its own todo, naming rest_until, and writes nothing", async () => {
    const { mine, myTodo } = await aPortfolio();
    const doTools = await productTools(mine.id, "some-session-id", myTodo.id);
    await expect(async () =>
      run(doTools, "update_todo", { todo_id: myTodo.ref, title: "Changed", surfaces_on: "2999-01-01" }),
    ).rejects.toThrow(/the todo you are on — a wait of days on it is `rest_until`/);
    expect((await getTodo(myTodo.id))!.title).toBe(myTodo.title);
    expect((await getTodo(myTodo.id))!.surfacesOn).toBeNull();
    // Taking a schedule off is not a schedule, and is still its own to write.
    expect(() => run(doTools, "update_todo", { todo_id: myTodo.ref, surfaces_on: null })).not.toThrow();
  });

  it("refuses a todo another session is live on, or whose Do is resting", async () => {
    const live = new Set<string>();
    const { myTodo, theirTodo, tools } = await aPortfolio(() => live);
    live.add(theirTodo.id);
    await expect(async () => run(tools, "update_todo", { todo_id: theirTodo.ref, surfaces_on: "2999-01-01" })).rejects.toThrow(
      /has a live session on it/,
    );
    await setTodoRest(BY_PLATFORM, myTodo.id, { at: "2999-01-01T09:00:00.000Z", why: "the transfer", for: "blocked" });
    await expect(async () => run(tools, "update_todo", { todo_id: myTodo.ref, surfaces_on: "2999-01-01" })).rejects.toThrow(
      /resting on the clock/,
    );
    expect((await getTodo(myTodo.id))!.surfacesOn).toBeNull();
    expect((await getTodo(theirTodo.id))!.surfacesOn).toBeNull();
  });

  it("refuses a live todo on the front door and a client session's surface too", async () => {
    const { theirTodo } = await aPortfolio();
    const live = async () => new Set([theirTodo.id]);
    const client = await createClient(`Door${n}`);
    for (const tools of [frontDoorTools(live), clientDocsTools(client.id, undefined, undefined, live)]) {
      await expect(async () => run(tools, "update_todo", { todo_id: theirTodo.ref, surfaces_on: "2999-01-01" })).rejects.toThrow(
        /has a live session on it/,
      );
    }
    expect((await getTodo(theirTodo.id))!.surfacesOn).toBeNull();
  });

  it("still asks for something to update", async () => {
    const { myTodo, tools } = await aPortfolio();
    await expect(async () => run(tools, "update_todo", { todo_id: myTodo.ref })).rejects.toThrow(
      /pass title, body, surfaces_on, incident, milestone, wait, needs and\/or epic/,
    );
  });
});

/*
 * AFK-1180. A todo's wait through the side door: `add_todo` and
 * `update_todo` take one, `list_todos` names waiting work apart from open,
 * and `wait: null` lifts it by hand.
 */
describe("a todo that waits", () => {
  it("is filed with its wait, listed apart from open, and lifted by update_todo", async () => {
    const { tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", { title: "Read the disk after the install", wait: { install: "b42c2dd" } });
    expect(filed.waitsOn).toBe("An install carrying b42c2dd");
    const listing = await json(tools, "list_todos", {});
    expect(listing.open.map((row: { ref: string }) => row.ref)).not.toContain(filed.ref);
    expect(listing.waiting).toEqual([
      { ref: filed.ref, id: filed.id, title: "Read the disk after the install", waitsOn: "An install carrying b42c2dd" },
    ]);
    const rewritten = await json(tools, "update_todo", {
      todo_id: filed.ref,
      wait: { written: "the user says the disk is quiet", recheck_on: "2099-01-01" },
    });
    expect(rewritten.waitsOn).toBe("the user says the disk is quiet");
    expect(rewritten.recheckOn).toBe("2099-01-01");
    const lifted = await json(tools, "update_todo", { todo_id: filed.ref, wait: null });
    expect(lifted).not.toHaveProperty("waitsOn");
    expect(lifted.lifted).toMatch(/^Lifted by a session, .* UTC: it waited on the user says the disk is quiet\.$/);
    expect((await getTodo(filed.id))!.awaits).toBeNull();
    expect(await json(tools, "list_todos", {})).not.toHaveProperty("waiting");
  });

  /* AFK-11122: an occurrence afk records, stamped with the moment it was written, and checked against the product's targets. */
  it("is filed waiting on an occurrence afk records, refused where the product has no such target", async () => {
    const { tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", { title: "Read the first export", wait: { occurrence: { export: true } } });
    expect(filed.waitsOn).toMatch(/^An export of the record of changes, after \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    expect((await getTodo(filed.id))!.awaits).toEqual({ kind: "occurrence", occurrence: { on: "export" }, after: expect.any(String) });
    await expect(async () =>
      run(tools, "update_todo", { todo_id: filed.ref, wait: { occurrence: { judgement: { target: "nowhere", state: "refused" } } } }),
    ).rejects.toThrow(/has no delivery target nowhere/);
    expect((await getTodo(filed.id))!.awaits).toMatchObject({ kind: "occurrence", occurrence: { on: "export" } });
  });

  it("records when a wait was set, takes a re-check date, and re-dates the wait standing with recheck_on alone (AFK-1537)", async () => {
    const { tools } = await aPortfolio();
    await expect(async () => run(tools, "add_todo", { title: "In prose", wait: { written: "the user says so" } })).rejects.toThrow(
      /give a written wait recheck_on/,
    );
    await expect(async () => run(tools, "add_todo", { title: "Dated only", wait: { recheck_on: "2099-01-01" } })).rejects.toThrow(
      /name what the todo waits on/,
    );
    await expect(async () =>
      run(tools, "add_todo", { title: "Dated today", wait: { install: "b42c2dd", recheck_on: "2000-01-01" } }),
    ).rejects.toThrow(/not after today/);
    const filed = await json(tools, "add_todo", { title: "After the install", wait: { install: "b42c2dd" } });
    const set = (await getTodo(filed.id))!;
    expect(set.awaitSetAt).not.toBeNull();
    expect(set.awaitRecheckOn).toBeNull();
    const redated = await json(tools, "update_todo", { todo_id: filed.ref, wait: { recheck_on: "2099-02-03" } });
    expect(redated.recheckOn).toBe("2099-02-03");
    const after = (await getTodo(filed.id))!;
    expect(after.awaits).toEqual(set.awaits);
    expect(after.awaitSetAt).toBe(set.awaitSetAt);
    expect(after.awaitRecheckOn).toBe("2099-02-03");
    await json(tools, "update_todo", { todo_id: filed.ref, wait: null });
    expect((await getTodo(filed.id))!.awaitRecheckOn).toBeNull();
    await expect(async () => run(tools, "update_todo", { todo_id: filed.ref, wait: { recheck_on: "2099-02-03" } })).rejects.toThrow(
      /no wait to re-date/,
    );
  });

  it("refuses two kinds at once, and a bad commit, writing nothing", async () => {
    const { myTodo, tools } = await aPortfolio();
    await expect(async () =>
      run(tools, "update_todo", { todo_id: myTodo.ref, title: "Changed", wait: { install: "b42c2dd", written: "and this" } }),
    ).rejects.toThrow(/one thing/);
    await expect(async () => run(tools, "update_todo", { todo_id: myTodo.ref, wait: { install: "zzzzzzz" } })).rejects.toThrow(
      /not a commit/,
    );
    expect((await getTodo(myTodo.id))!.title).toBe(myTodo.title);
    expect((await getTodo(myTodo.id))!.awaits).toBeNull();
  });

  it("refuses an install wait on a commit off afk's main, writing nothing, and stores one on it by its full sha (AFK-11130)", async () => {
    const saved = process.env.AFK_HISTORY_PLATFORM;
    const afk = await createProduct(`afk-11130 side door ${Math.random().toString(36).slice(2, 8)}`);
    await createProductRepo(afk.id, "afk");
    afkMain.slug = afk.slug!;
    process.env.AFK_HISTORY_PLATFORM = afk.slug!;
    try {
      const { myTodo, tools } = await aPortfolio();
      const refusal = "cffafb18 is no commit of afk's, so no install of afk will ever carry it. An install wait names a commit on afk's main: name the commit of afk's main an install must carry instead.";
      await expect(async () => run(tools, "add_todo", { title: "After the build", wait: { install: "cffafb18" } })).rejects.toThrow(refusal);
      expect((await listTodosForProduct(myTodo.productId)).map((t) => t.title)).not.toContain("After the build");
      await expect(async () => run(tools, "update_todo", { todo_id: myTodo.ref, wait: { install: "cffafb18" } })).rejects.toThrow(refusal);
      expect((await getTodo(myTodo.id))!.awaits).toBeNull();
      // The same tool lets a commit on main through, stored by its full sha.
      const filed = await json(tools, "add_todo", { title: "After the install", wait: { install: "b42c2dd" } });
      expect((await getTodo(filed.id))!.awaits).toEqual({ kind: "install", commit: afkMain.sha });
      await json(tools, "update_todo", { todo_id: myTodo.ref, wait: { install: "B42C2DD0E" } });
      expect((await getTodo(myTodo.id))!.awaits).toEqual({ kind: "install", commit: afkMain.sha });
    } finally {
      if (saved === undefined) delete process.env.AFK_HISTORY_PLATFORM;
      else process.env.AFK_HISTORY_PLATFORM = saved;
    }
  });

  it("refuses the calling Do its own todo, naming wait_for, and a todo another session is live on", async () => {
    const { mine, myTodo } = await aPortfolio();
    const doTools = await productTools(mine.id, "some-session-id", myTodo.id);
    await expect(async () => run(doTools, "update_todo", { todo_id: myTodo.ref, wait: { install: "b42c2dd" } })).rejects.toThrow(
      /the todo you are on — the Do on it waits with `wait_for`/,
    );
    const live = new Set<string>();
    const { theirTodo, tools } = await aPortfolio(() => live);
    live.add(theirTodo.id);
    await expect(async () => run(tools, "update_todo", { todo_id: theirTodo.ref, wait: { install: "b42c2dd" } })).rejects.toThrow(
      /has a live session on it — end it before setting a wait/,
    );
    expect((await getTodo(theirTodo.id))!.awaits).toBeNull();
  });
});

/*
 * AFK-170. Needs edges through the side door: a session writes them with
 * `add_todo` and `update_todo`'s whole set, and reads them on `list_todos` and
 * `read_todo`.
 */
describe("needs edges", () => {
  it("are filed with a todo, across products, and read from both ends", async () => {
    const { theirTodo, sibling, tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", { title: "After theirs", needs: [theirTodo.ref] });
    expect(filed.needs).toEqual([theirTodo.ref]);
    const mine = await json(tools, "read_todo", { todo_id: filed.ref });
    expect(mine.needs).toEqual([
      { ref: theirTodo.ref, product: sibling.name, title: theirTodo.title, state: "open", outcome: null },
    ]);
    const theirs = await json(tools, "read_todo", { todo_id: theirTodo.ref });
    expect(theirs.neededBy.map((n: { ref: string }) => n.ref)).toEqual([filed.ref]);
    expect(theirs).not.toHaveProperty("needs");
  });

  it("mark an open row with what it needs until that closes as done, and only done", async () => {
    const { mine, myTodo, theirTodo, tools } = await aPortfolio();
    const extra = await createTodo(mine.id, "Extra", BY_HUMAN);
    await json(tools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref, extra.ref] });
    const row = async () =>
      (await json(tools, "list_todos", {})).open.find((r: { ref: string }) => r.ref === myTodo.ref);
    expect((await row()).unmetNeeds).toEqual([theirTodo.ref, extra.ref]);
    await setTodoState(BY_PLATFORM, theirTodo.id, "closed", "done");
    await setTodoState(BY_PLATFORM, extra.id, "closed", "wont_do");
    expect((await row()).unmetNeeds).toEqual([extra.ref]);
  });

  it("are replaced whole by update_todo, cut by an empty list, and a loop writes nothing", async () => {
    const { myTodo, theirTodo, tools } = await aPortfolio();
    await json(tools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref] });
    await expect(async () =>
      run(tools, "update_todo", { todo_id: theirTodo.ref, title: "Changed", needs: [myTodo.ref] }),
    ).rejects.toThrow(/loop/);
    expect((await getTodo(theirTodo.id))!.title).toBe(theirTodo.title);
    const cut = await json(tools, "update_todo", { todo_id: myTodo.ref, needs: [] });
    expect(cut.needs).toEqual([]);
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("needs");
  });

  /* AFK-2904. Each edge records the session that added it, once: a whole
     set sent back keeps the adder of every edge already there. */
  it("record the session that adds each, and update_todo keeps the adders of the edges it doesn't change", async () => {
    const { mine, myTodo, theirTodo, tools } = await aPortfolio();
    const extra = await createTodo(mine.id, "Extra", BY_HUMAN);
    const filed = await json(tools, "add_todo", { title: "Filed needing", needs: [theirTodo.ref] });
    expect(whoAdded(await addersOf((await getTodo(filed.ref))!.id))).toEqual([[theirTodo.title, "some-session-id", null]]);
    await json(tools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref] });
    const before = await addersOf(myTodo.id);
    const other = await productTools(mine.id, "another-session-id");
    await json(other, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref, extra.ref] });
    const after = await addersOf(myTodo.id);
    expect(whoAdded(after)).toEqual([
      [theirTodo.title, "some-session-id", null],
      ["Extra", "another-session-id", null],
    ]);
    expect(after[0].addedAt).toBe(before[0].addedAt);
  });

  /* AFK-1178. AFK-963's Do gave its own started todo three open needs and
     ended, reading as parked: nothing starts a todo on Activity, and a need
     closing revived nobody. Since AFK-1921 a Do's need there parks it
     (need-park.test.ts); a session on the todo without the card, as here,
     has no park, so it is still refused. */
  describe("on the calling session's own todo, on Activity, without the card", () => {
    async function aStartedDo() {
      const portfolio = await aPortfolio();
      await setTodoOnActivity(BY_PLATFORM, portfolio.myTodo.id, true);
      const doTools = await productTools(portfolio.mine.id, "some-session-id", portfolio.myTodo.id);
      return { ...portfolio, doTools };
    }

    it("refuses an open need, naming the Do, and writes nothing", async () => {
      const { myTodo, theirTodo, doTools } = await aStartedDo();
      await expect(async () =>
        run(doTools, "update_todo", { todo_id: myTodo.ref, title: "Changed", needs: [theirTodo.ref] }),
      ).rejects.toThrow(/the todo you are on, and it has started — a need written there parks the Do on it/);
      await expect(async () => run(doTools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref] })).rejects.toThrow(
        /Say it to the Do on/,
      );
      expect((await getTodo(myTodo.id))!.title).toBe(myTodo.title);
      expect(await json(doTools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("needs");
    });

    it("refuses one closed as won't do, which is unmet too", async () => {
      const { myTodo, theirTodo, doTools } = await aStartedDo();
      await setTodoState(BY_PLATFORM, theirTodo.id, "closed", "wont_do");
      await expect(async () => run(doTools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref] })).rejects.toThrow(
        /it has started/,
      );
    });

    it("still takes a need on any other todo, and the same need there", async () => {
      const { mine, theirTodo, doTools } = await aStartedDo();
      const sibling = await createTodo(mine.id, "What is left", BY_HUMAN);
      const written = await json(doTools, "update_todo", { todo_id: sibling.ref, needs: [theirTodo.ref] });
      expect(written.needs).toEqual([theirTodo.ref]);
    });

    it("still takes a met need, keeps a standing one, and removes needs", async () => {
      const { mine, myTodo, theirTodo, doTools } = await aStartedDo();
      const done = await createTodo(mine.id, "Already done", BY_HUMAN);
      await setTodoState(BY_PLATFORM, done.id, "closed", "done");
      expect((await json(doTools, "update_todo", { todo_id: myTodo.ref, needs: [done.ref] })).needs).toEqual([done.ref]);
      // An edge written before Start (by an exploration or a person) stands.
      await setTodoOnActivity(BY_PLATFORM, myTodo.id, false);
      await json(doTools, "update_todo", { todo_id: myTodo.ref, needs: [done.ref, theirTodo.ref] });
      await setTodoOnActivity(BY_PLATFORM, myTodo.id, true);
      expect((await json(doTools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref, done.ref] })).needs).toEqual([
        done.ref,
        theirTodo.ref,
      ]);
      expect((await json(doTools, "update_todo", { todo_id: myTodo.ref, needs: [] })).needs).toEqual([]);
    });

    it("still lets every other session write it: an exploration's, a person's on the board", async () => {
      const { myTodo, theirTodo, tools } = await aStartedDo();
      expect((await json(tools, "update_todo", { todo_id: myTodo.ref, needs: [theirTodo.ref] })).needs).toEqual([theirTodo.ref]);
    });

    it("still leaves a need on itself to the loop refusal", async () => {
      const { myTodo, doTools } = await aStartedDo();
      await expect(async () => run(doTools, "update_todo", { todo_id: myTodo.ref, needs: [myTodo.ref] })).rejects.toThrow(
        /itself|loop/,
      );
    });
  });

  it("file nothing when a need names no todo", async () => {
    const { mine, tools } = await aPortfolio();
    const before = (await listTodosForProduct(mine.id)).length;
    await expect(async () => run(tools, "add_todo", { title: "Orphan", needs: ["NOPE-9999"] })).rejects.toThrow(
      /no todo NOPE-9999/,
    );
    expect(await listTodosForProduct(mine.id)).toHaveLength(before);
  });
});

/* AFK-205. An epic's ref is read as the group it names, and a todo in one
   names it — both ways, as an exploration's ref is. */
describe("read_todo and list_todos on epics", () => {
  async function anEpic() {
    const portfolio = await aPortfolio();
    const { mine, myTodo, theirTodo } = portfolio;
    const epic = await createEpic({
      productId: mine.id,
      title: `Couch tiers ${n}`,
      label: "Couch",
      body: "what the group is for",
      creatorSessionId: "some-session-id",
    });
    await setTodoEpic(BY_PLATFORM, myTodo.ref, epic.ref);
    await setTodoEpic(BY_PLATFORM, theirTodo.ref, epic.ref);
    await setTodoState(BY_PLATFORM, theirTodo.id, "closed", "wont_do");
    return { ...portfolio, epic };
  }

  it("answers an epic's ref with its words, home and members", async () => {
    const { epic, mine, sibling, myTodo, theirTodo, tools } = await anEpic();
    expect(await json(tools, "read_todo", { todo_id: epic.ref.toLowerCase() })).toEqual({
      ref: epic.ref,
      names: "epic",
      id: epic.id,
      title: epic.title,
      label: "Couch",
      body: "what the group is for",
      product: mine.name,
      createdAt: epic.createdAt,
      members: [
        { ref: myTodo.ref, title: myTodo.title, state: "open", outcome: null },
        {
          ref: theirTodo.ref,
          product: sibling.name,
          title: theirTodo.title,
          state: "closed",
          outcome: "wont_do",
        },
      ],
      drawnBy: [],
    });
  });

  /* AFK-296: adr/0036 records that a wake happened and nothing about what
     came of it, and the judgement the user deferred — is the wake worth its
     cost? — is made on exactly that. AFK-1319 made a session's whole yield
     the unit, so the tally is the exploration's and an epic says none. */
  it("says what came of each wake given to review an exploration's work, and nothing on an epic", async () => {
    const { mine, tools } = await aPortfolio();
    const exploration = await createSession("product", mine.id, "Drew the epic");
    const filedByIt = async (title: string) =>
      await createTodo(mine.id, title, { creator: "agent", sessionId: exploration.id });
    const epic = await createEpic({
      productId: mine.id,
      title: "The work",
      creatorSessionId: exploration.id,
    });
    const member = await filedByIt("The first todo");
    await setTodoEpic(BY_PLATFORM, member.ref, epic.ref);
    await setTodoState(BY_PLATFORM, member.id, "closed");
    await markWorkReviewed(exploration.id);
    // Nothing until it has been woken once.
    expect(await json(tools, "read_todo", { todo_id: exploration.ref! })).not.toHaveProperty(
      "workReviews",
    );

    // A wake that produced nothing — the ordinary outcome adr/0036's own
    // message says costs nothing to report.
    await laterMs();
    await appendSessionEvent(exploration.id, "work_review", { revived: true });
    expect((await json(tools, "read_todo", { todo_id: exploration.ref! })).workReviews).toEqual({
      woken: 1,
      produced: 0,
    });

    // A second wake, on an origin that was already live, which then cards,
    // files a todo and corrects the plan. The waits are the store's clock: a
    // wake and what came of it are milliseconds apart here and minutes apart
    // in life, and an outcome has to be strictly after the wake it is
    // credited to.
    await laterMs();
    await appendSessionEvent(exploration.id, "work_review", { revived: false });
    await laterMs();
    await appendSessionEvent(exploration.id, "permission_request", {
      requestId: "r1",
      toolName: "mcp__harness__ask_questions",
    });
    await filedByIt("A todo the plan needed");
    await createDoc({ sessionId: exploration.id, plan: true }, "The plan", "corrected");
    expect((await json(tools, "read_todo", { todo_id: exploration.ref! })).workReviews).toEqual({
      woken: 2,
      produced: 1,
    });
    expect(await json(tools, "read_todo", { todo_id: epic.ref })).not.toHaveProperty("reviews");
  });

  /* AFK-206: the plan drawn across an epic's members is on the epic, and
     both reads carry it. */
  /* AFK-1315 (ADR 0089): an epic owns no documents. Its plans are its
     filers', named under `drawnBy` on the epic and `filedBy` on a member, and
     on the exploration's own read; a draft or a record is no plan. */
  it("names the filer's plans and designs on the epic, the member and the exploration", async () => {
    const { epic, myTodo, tools } = await anEpic();
    const exploration = await createSession("product", epic.productId, "Drew it");
    const filed = await createTodo(epic.productId, "Filed by it", { creator: "agent", sessionId: exploration.id });
    await setTodoEpic(BY_PLATFORM, filed.ref, epic.ref);
    const plan = await createDoc({ sessionId: exploration.id, plan: true }, "The plan", "…");
    await createDoc({ sessionId: exploration.id }, "A draft", "…");
    await createDoc({ sessionId: exploration.id, record: true }, "A record", "…");
    const plans = [{ id: plan.id, title: "The plan" }];

    const onEpic = await json(tools, "read_todo", { todo_id: epic.ref });
    expect(onEpic).not.toHaveProperty("documents");
    expect(onEpic.drawnBy).toEqual([
      { ref: exploration.ref, sessionId: exploration.id, title: "Drew it", plans },
    ]);
    const member = await json(tools, "read_todo", { todo_id: filed.ref });
    expect(member.filedBy.plans).toEqual(plans);
    expect(member.epic).toEqual({ ref: epic.ref, title: epic.title, label: "Couch" });
    expect((await json(tools, "read_todo", { todo_id: exploration.ref! })).plans).toEqual(plans);
    // A member a person filed names nobody.
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("filedBy");
  });

  /* AFK-2118: `drawnBy` reads through the pane's own reading, so it names
     the filers as the pane does, oldest filing first, while the members
     list newest filed first, as the Todos tab does (AFK-2910). */
  it("lists the epic's members newest filed first, and names its filers oldest filing first", async () => {
    const { epic, tools } = await anEpic();
    const first = await createSession("product", epic.productId, "Filed first");
    const second = await createSession("product", epic.productId, "Filed second");
    const early = await createTodo(epic.productId, "filed first", { creator: "agent", sessionId: first.id });
    await laterMs();
    const late = await createTodo(epic.productId, "filed second", { creator: "agent", sessionId: second.id });
    await setTodoEpic(BY_PLATFORM, early.ref, epic.ref);
    await setTodoEpic(BY_PLATFORM, late.ref, epic.ref);
    const plan = await createDoc({ sessionId: second.id, plan: true }, "Second's plan", "…");

    const onEpic = await json(tools, "read_todo", { todo_id: epic.ref });
    const listed = onEpic.members.map((m: { ref: string }) => m.ref);
    expect(listed.indexOf(late.ref)).toBeLessThan(listed.indexOf(early.ref));
    expect(onEpic.drawnBy).toEqual([
      { ref: first.ref, sessionId: first.id, title: "Filed first" },
      { ref: second.ref, sessionId: second.id, title: "Filed second", plans: [{ id: plan.id, title: "Second's plan" }] },
    ]);
  });

  it("names the epic a todo is in, and nothing where it is in none", async () => {
    const { epic, myTodo, tools } = await anEpic();
    expect((await json(tools, "read_todo", { todo_id: myTodo.ref })).epic).toEqual({
      ref: epic.ref,
      title: epic.title,
      label: "Couch",
    });
    const loose = await createTodo(epic.productId, "loose", BY_HUMAN);
    expect(await json(tools, "read_todo", { todo_id: loose.ref })).not.toHaveProperty("epic");
  });

  /* AFK-375: a member with none of its own falls back to its epic's, and
     says so; its own always wins, and a todo in no epic at all reports
     neither. */
  it("gives a todo its own acceptance criteria, or its epic's where it has none", async () => {
    const { epic, myTodo, tools } = await anEpic();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty(
      "acceptance",
    );

    await setEpicAcceptance(epic.id, "Every member prints a receipt");
    const fromEpic = await json(tools, "read_todo", { todo_id: myTodo.ref });
    expect(fromEpic.acceptance).toBe("Every member prints a receipt");
    expect(fromEpic.acceptanceFrom).toBe("epic");

    await setTodoAcceptance(BY_PLATFORM, myTodo.id, "Tapping Save shows a receipt");
    const own = await json(tools, "read_todo", { todo_id: myTodo.ref });
    expect(own.acceptance).toBe("Tapping Save shows a receipt");
    expect(own).not.toHaveProperty("acceptanceFrom");

    const loose = await createTodo(epic.productId, "loose", BY_HUMAN);
    expect(await json(tools, "read_todo", { todo_id: loose.ref })).not.toHaveProperty(
      "acceptance",
    );
  });

  it("reads an epic's own acceptance criteria on its ref", async () => {
    const { epic, tools } = await anEpic();
    await setEpicAcceptance(epic.id, "Every member prints a receipt");
    expect((await json(tools, "read_todo", { todo_id: epic.ref })).acceptance).toBe(
      "Every member prints a receipt",
    );
  });

  it("carries the epic's ref on a list row that has one", async () => {
    const { epic, myTodo, tools } = await anEpic();
    const loose = await createTodo(epic.productId, "loose", BY_HUMAN);
    const { open } = await json(tools, "list_todos", {});
    expect(open.find((r: { ref: string }) => r.ref === myTodo.ref).epic).toBe(epic.ref);
    expect(open.find((r: { ref: string }) => r.ref === loose.ref)).not.toHaveProperty("epic");
  });

  it("refuses to write a todo through an epic's ref, saying what it is", async () => {
    const { epic, tools } = await anEpic();
    await expect(async () => run(tools, "update_todo", { todo_id: epic.ref, title: "x" })).rejects.toThrow(
      /is an epic, not a todo/,
    );
  });
});

/*
 * AFK-654. `edit_todo` and a schedule decide on a read and write later; the
 * store holds each write to that read, so a change made in between is not
 * undone and a todo started in between is not scheduled.
 */
describe("writes held to what was read", () => {
  it("lands an edit only on the body it was applied to", async () => {
    const product = await createProduct(`Cas ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN, "one two");
    await updateTodo(BY_PLATFORM, todo.id, { body: "one two three" });
    expect(await updateTodo(BY_PLATFORM, todo.id, { body: "ONE two" }, { ifBody: "one two" })).toBeNull();
    expect((await getTodo(todo.id))!.body).toBe("one two three");
    expect((await updateTodo(BY_PLATFORM, todo.id, { body: "ONE two three" }, { ifBody: "one two three" }))!.body).toBe("ONE two three");
  });

  it("refuses a day or ice on a todo started since the check", async () => {
    const product = await createProduct(`Cas ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    const seen = { onActivityAt: todo.onActivityAt };
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await expect(async () => await setTodoSurfacesOn(BY_PLATFORM, todo.id, "2999-01-01", seen)).rejects.toThrow(/was started.*while it was being scheduled/);
    await expect(async () => await setTodoIced(BY_PLATFORM, todo.id, true)).rejects.toThrow(/on Activity/);
    const after = (await getTodo(todo.id))!;
    expect(after.surfacesOn).toBeNull();
    expect(after.icedAt).toBeNull();

    // Parked with nothing live, a day still lands as read.
    const parked = { onActivityAt: after.onActivityAt };
    expect((await setTodoSurfacesOn(BY_PLATFORM, todo.id, "2999-01-01", parked))!.surfacesOn).toBe("2999-01-01");
  });
});

/*
 * AFK-2676. A milestone through the side door: an exploration files one,
 * read_todo says so, and false clears it.
 */
describe("a milestone", () => {
  it("is marked when filing or later, read back by read_todo, and cleared with false", async () => {
    const { myTodo, tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", { title: "The shop takes its first order", milestone: true });
    expect(filed.milestone).toBe(true);
    expect(await json(tools, "read_todo", { todo_id: filed.ref })).toMatchObject({ milestone: true });
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("milestone");
    expect((await json(tools, "update_todo", { todo_id: myTodo.ref, milestone: true })).milestone).toBe(true);
    expect((await getTodo(myTodo.id))!.milestoneAt).not.toBeNull();
    expect((await json(tools, "update_todo", { todo_id: myTodo.ref, milestone: false })).milestone).toBe(false);
    expect((await getTodo(myTodo.id))!.milestoneAt).toBeNull();
  });
});

/*
 * AFK-1181. An incident through the side door: its filer marks it with one
 * line when filing or later, every reader sees the line, and null takes it
 * off.
 */
describe("an incident", () => {
  it("is marked when filing, and read back by read_todo and list_todos", async () => {
    const { mine, tools } = await aPortfolio();
    const filed = await json(tools, "add_todo", { title: "prd is down", incident: "prd returns 502 since 14:10" });
    expect(filed.incident).toBe("prd returns 502 since 14:10");
    const read = await json(tools, "read_todo", { todo_id: filed.ref });
    expect(read).toMatchObject({ incident: "prd returns 502 since 14:10", incidentAt: expect.any(String) });
    const listed = await json(tools, "list_todos", { product_id: mine.id });
    expect(listed.open.find((t: { ref: string }) => t.ref === filed.ref).incident).toBe("prd returns 502 since 14:10");
  });

  it("is marked later and taken off with null, and a quiet todo says nothing of it", async () => {
    const { myTodo, tools } = await aPortfolio();
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("incident");
    expect((await json(tools, "update_todo", { todo_id: myTodo.ref, incident: "stg is down" })).incident).toBe("stg is down");
    expect((await getTodo(myTodo.id))!.incident).toBe("stg is down");
    expect((await json(tools, "update_todo", { todo_id: myTodo.ref, incident: null })).incident).toBeNull();
    expect((await getTodo(myTodo.id))!).toMatchObject({ incident: null, incidentAt: null });
  });

  it("shows why the sweep passes it over as waits, and a stop and a failed start on any open todo (AFK-3995)", async () => {
    const { myTodo, tools } = await aPortfolio();
    const quiet = await json(tools, "read_todo", { todo_id: myTodo.ref });
    for (const field of ["waits", "stopped", "startBackoff"]) expect(quiet).not.toHaveProperty(field);
    await setTodoOnActivity(BY_PLATFORM, myTodo.id, true);
    await setTodoOnActivity(BY_PLATFORM, myTodo.id, false, { id: "p-1", name: "Sam Rivers" });
    await recordStartFailure(myTodo.id, "didn't start · boom");
    await setTodoIncident(BY_PLATFORM, myTodo.id, "stg is down");
    await stampIncidentWait(myTodo.id, { kind: "stopped", line: "stopped by Sam" });
    const read = await json(tools, "read_todo", { todo_id: myTodo.ref });
    expect(read.waits).toEqual({ line: "stopped by Sam", since: expect.any(String) });
    expect(read.stopped).toEqual({ at: expect.any(String), by: "Sam Rivers" });
    expect(read.startBackoff).toEqual({ why: "didn't start · boom", failures: 1, nextTryAt: expect.any(String) });
    expect(Date.parse(read.startBackoff.nextTryAt) - Date.now()).toBeGreaterThan(30_000);
    // Unmarked, the line says nothing, whatever the sweep last wrote.
    await setTodoIncident(BY_PLATFORM, myTodo.id, null);
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("waits");
  });

  it("names a need in its waits line only where the reader sees its product, in the words its needs use (AFK-14634)", async () => {
    const { myTodo, theirTodo, tools } = await aPortfolio();
    const apart = await createProduct(`Apart ${n}`, { clientId: (await createClient(`Globex${n}`)).id });
    const unseen = await createTodo(apart.id, "Work of another client's", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, myTodo.id, theirTodo.id);
    await addTodoNeed(BY_PLATFORM, myTodo.id, unseen.id);
    await setTodoIncident(BY_PLATFORM, myTodo.id, "stg is down");
    // The stamp is the sweep's own, whole.
    await stampIncidentWait(myTodo.id, standingWait({ ...myTodo, stoppedAt: null, stoppedBy: null }, [theirTodo, unseen])!);
    const read = await json(tools, "read_todo", { todo_id: myTodo.ref });
    expect(read.waits.line).toBe(`it needs ${theirTodo.ref}, ${HIDDEN_TODO} done first`);
    expect(JSON.stringify(read)).not.toContain(unseen.ref);
    expect(read.needs.map((need: { title: string }) => need.title)).toContain(HIDDEN_TODO);
  });

  it("is one line, and only an open todo takes one", async () => {
    const { myTodo, tools } = await aPortfolio();
    await expect(async () => run(tools, "update_todo", { todo_id: myTodo.ref, incident: "one\ntwo" })).rejects.toThrow(
      /one line/,
    );
    await setTodoState(BY_PLATFORM, myTodo.id, "closed");
    await expect(async () => run(tools, "update_todo", { todo_id: myTodo.ref, incident: "broken" })).rejects.toThrow(
      /only an open todo can be marked an incident/,
    );
    expect((await getTodo(myTodo.id))!.incident).toBeNull();
  });
});

/**
 * A session's writes bring a todo's outside needs into the order (AFK-1375):
 * a need, an epic joined or an incident mark on a todo that is then in the
 * order places the need as Place would, on the session's own product only,
 * recorded as nobody's hand.
 */
describe("add_todo and update_todo bring outside needs into the order", () => {
  async function placedWorld() {
    const product = await createProduct(`Bring ${n++} ${Math.random().toString(36).slice(2)}`);
    const epic = await createEpic({ productId: product.id, title: "Publish" });
    const member = await createTodo(product.id, "publish it", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await queue([member.id]);
    const session = await createSession("todo", member.id, "Do");
    const placed = async (productId = product.id) =>
      (await listPlacements([productId])).filter((p) => p.position !== null).sort((a, b) => a.position! - b.position!);
    // Only an exploration or the product manager files into an epic (AFK-2929).
    const explorer = await createSession("product", product.id, "Drew it");
    return { product, epic, member, session, tools: sideDoorTools(product.id, session.id), exploring: sideDoorTools(product.id, explorer.id), placed };
  }

  it("update_todo's new need on a todo in a placed row places the need's row just ahead", async () => {
    const { product, epic, member, tools, placed } = await placedWorld();
    const need = await alone(product.id, "the need");
    const out = await json(tools, "update_todo", { todo_id: member.ref, needs: [need.ref] });
    expect(out.broughtIntoOrder).toEqual([need.ref]);
    expect((await placed()).map((p) => [p.key, p.movedBy ?? null])).toEqual([
      [rowKeyOf(need), null],
      [epicKey(epic.id), "person"],
    ]);
    // The same set again adds nothing, so a row a person unplaced stays out.
    await unplaceRow(BY_PLATFORM, product.id, rowKeyOf(need));
    expect((await json(tools, "update_todo", { todo_id: member.ref, needs: [need.ref] })).broughtIntoOrder).toBeUndefined();
    expect((await placed()).map((p) => p.key)).toEqual([epicKey(epic.id)]);
  });

  it("add_todo filed into a placed epic with a need brings the need", async () => {
    const { product, epic, exploring, placed } = await placedWorld();
    const need = await alone(product.id, "the need");
    const out = await json(exploring, "add_todo", { title: "more of it", needs: [need.ref], epic: epic.ref });
    expect(out.broughtIntoOrder).toEqual([need.ref]);
    expect((await placed()).map((p) => p.key)).toEqual([rowKeyOf(need), epicKey(epic.id)]);
  });

  it("update_todo's epic join and incident mark bring the todo's needs", async () => {
    const { product, epic, tools, exploring, placed } = await placedWorld();
    const joiner = await createTodo(product.id, "joins", BY_HUMAN);
    const need = await alone(product.id, "joiner's need");
    await addTodoNeed(BY_PLATFORM, joiner.id, need.id);
    expect((await json(exploring, "update_todo", { todo_id: joiner.ref, epic: epic.ref })).broughtIntoOrder).toEqual([need.ref]);

    const broken = await createTodo(product.id, "broken", BY_HUMAN);
    const fix = await alone(product.id, "the fix it needs");
    await addTodoNeed(BY_PLATFORM, broken.id, fix.id);
    expect((await json(tools, "update_todo", { todo_id: broken.ref, incident: "prd returns 502" })).broughtIntoOrder).toEqual([fix.ref]);
    expect((await placed()).map((p) => p.key)).toEqual([rowKeyOf(need), epicKey(epic.id), rowKeyOf(fix)]);
  });

  it("never places another product's work", async () => {
    const { member, tools, placed } = await placedWorld();
    const other = await createProduct(`Other ${n++} ${Math.random().toString(36).slice(2)}`);
    const there = await createTodo(other.id, "over there", BY_HUMAN);
    expect((await json(tools, "update_todo", { todo_id: member.ref, needs: [there.ref] })).broughtIntoOrder).toBeUndefined();
    expect(await placed(other.id)).toEqual([]);
  });
});

/*
 * AFK-4688. A finding wake files one todo for its findings: from the moment
 * the wake's words reach a session, add_todo refuses it a second ordinary
 * todo on the same product, naming the first, so the finding is folded in
 * as a done-when. A line-stopper (an incident), an epic's member, a
 * milestone and a todo filed `apart` go through, and none of them is the
 * roll-up.
 */
describe("a finding wake's roll-up", () => {
  async function aWake() {
    const { mine, sibling } = await aPortfolio();
    const session = await createSession("product", mine.id, "Route timings · 4 Nov");
    let since: Date | null = null;
    const tools = await productTools(mine.id, session.id, undefined, { hooks: { rollUpSince: () => since } });
    return { mine, sibling, session, tools, wake: () => { since = new Date(); } };
  }

  it("files three ordinary findings as one todo with three done-whens, and an incident on its own", async () => {
    const { mine, tools, wake } = await aWake();
    wake();
    const rollUp = await json(tools, "add_todo", { title: "Route timings: three routes slowed", body: "1. GET /api/plan is over its target." });
    await expect(async () => run(tools, "add_todo", { title: "GET /api/inbox slowed" })).rejects.toThrow(
      `This wake has already filed ${rollUp.ref} for its findings`,
    );
    await json(tools, "edit_todo", { todo_id: rollUp.ref, old_string: "is over its target.", new_string: "is over its target.\n2. GET /api/inbox slowed." });
    await expect(async () => run(tools, "add_todo", { title: "GET /api/docs slowed" })).rejects.toThrow(rollUp.ref);
    await json(tools, "edit_todo", { todo_id: rollUp.ref, old_string: "slowed.", new_string: "slowed.\n3. GET /api/docs slowed." });
    const incident = await json(tools, "add_todo", { title: "The board returns 502", incident: "every page returns 502 since 10:02" });
    expect(incident.incident).toBe("every page returns 502 since 10:02");

    const open = (await listTodosForProduct(mine.id)).filter((t) => t.creatorSessionId && t.state === "open");
    expect(open.map((t) => t.ref).sort()).toEqual([rollUp.ref, incident.ref].sort());
    expect((await getTodo(rollUp.id))!.body).toBe("1. GET /api/plan is over its target.\n2. GET /api/inbox slowed.\n3. GET /api/docs slowed.");
  });

  it("lets apart, epic and milestone filings through without making any of them the roll-up", async () => {
    const { mine, sibling, tools, wake } = await aWake();
    wake();
    const apart = await json(tools, "add_todo", { title: "A token is read by a log line", apart: "a security finding judged real", body: "Seen in the gateway log." });
    expect((await getTodo(apart.id))!.body).toBe(`${APART_LINE} a security finding judged real\n\nSeen in the gateway log.`);
    const epic = await createEpic({ productId: mine.id, title: "Faster pages" });
    await json(tools, "add_todo", { title: "Plan reads once", epic: epic.ref });
    await json(tools, "add_todo", { title: "The shop takes its first order", milestone: true });
    const rollUp = await json(tools, "add_todo", { title: "Route timings: two routes slowed" });
    await expect(async () => run(tools, "add_todo", { title: "Another slow route" })).rejects.toThrow(rollUp.ref);
    // Each product's findings roll up on their own.
    await json(tools, "add_todo", { title: "The sibling's route slowed", product_id: sibling.id });
    await expect(async () => run(tools, "add_todo", { title: "The sibling's other route", product_id: sibling.id })).rejects.toThrow("This wake has already filed");
  });

  it("counts from the latest wake, and not at all where no wake's words reached the session", async () => {
    const { tools, wake } = await aWake();
    await json(tools, "add_todo", { title: "Filed before any wake" });
    await json(tools, "add_todo", { title: "Filed before any wake, again", apart: "ignored here" }).then(async (t) => {
      expect((await getTodo(t.id))!.body).toBe("");
    });
    wake();
    await json(tools, "add_todo", { title: "The first wake's roll-up" });
    await laterMs();
    wake();
    await json(tools, "add_todo", { title: "The next wake's roll-up" });
    await expect(async () => run(tools, "add_todo", { title: "The next wake's second" })).rejects.toThrow("already filed");
  });

  it("files a tier 1 or 2 finding apart and holds a tier 6 or 7 at the floor, neither of them the roll-up (AFK-4686)", async () => {
    const { mine, session, wake } = await aWake();
    await setProductRole(mine.id, "delivery_lead", true);
    let since: Date | null = null;
    const tools = await productTools(mine.id, session.id, undefined, { hooks: { rollUpSince: () => since } });
    since = new Date();
    const real = await json(tools, "add_todo", { title: "A token reaches a log line", tier: 2, body: "Seen in the gateway log." });
    expect((await getTodo(real.id))!.body).toBe(`${APART_LINE} tier 2 under the Balance standard\n\nSeen in the gateway log.`);
    const held = await json(tools, "add_todo", { title: "A label wraps on Settings", tier: 6 });
    expect(held.state).toBe("closed");
    const rollUp = await json(tools, "add_todo", { title: "Accessibility: one rule broken", tier: 4 });
    await expect(async () => run(tools, "add_todo", { title: "Accessibility: another rule", tier: 4 })).rejects.toThrow(rollUp.ref);
    expect((await json(tools, "add_todo", { title: "Another label wraps", tier: 7 })).state).toBe("closed");
    void wake;
  });

  it("frees the wake to file again once its roll-up has closed", async () => {
    const { tools, wake } = await aWake();
    wake();
    const rollUp = await json(tools, "add_todo", { title: "Accessibility: one rule broken" });
    await setTodoState(BY_PLATFORM, rollUp.id, "closed", "wont_do");
    expect((await json(tools, "add_todo", { title: "Accessibility: another rule broken" })).ref).toBeDefined();
  });
});

describe("read_todo's history (AFK-3142)", () => {
  it("pages a todo's changes newest first, as diffs, redacted, and gives its text at an entry", async () => {
    const { myTodo, tools } = await aPortfolio();
    // A key pasted in and edited out again stays in the log, and reads back redacted.
    await json(tools, "edit_todo", { todo_id: myTodo.ref, old_string: "waiting on the tier", new_string: "key AKIAIOSFODNN7EXAMPLE" });
    await json(tools, "edit_todo", { todo_id: myTodo.ref, old_string: "key AKIAIOSFODNN7EXAMPLE", new_string: "waiting on the tier, again" });
    const read = await json(tools, "read_todo", { todo_id: myTodo.ref, history: {} });
    const { entries, more } = read.history;
    expect(more).toBe(false);
    expect(entries.map((e: { field: string }) => e.field)).toEqual(["body", "body", "filed"]);
    expect(entries[0].by).toEqual({ session: "some-session-id" });
    expect(entries[2].by).toBe("unattributed");
    expect(entries[0].diff).toMatch(/^@@ 1\n\+ waiting on the tier, again\n- key /);
    expect(JSON.stringify(read.history)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    // The text as it stood once the key was written, redacted too.
    const at = await json(tools, "read_todo", { todo_id: myTodo.ref, history: { at: entries[1].id } });
    expect(at.history.asAt.title).toBe(myTodo.title);
    expect(at.history.asAt.body).toMatch(/^key /);
    expect(at.history.asAt.body).not.toContain("AKIAIOSFODNN7EXAMPLE");
    // Without `history`, the answer is as it was.
    expect(await json(tools, "read_todo", { todo_id: myTodo.ref })).not.toHaveProperty("history");
  });
});
