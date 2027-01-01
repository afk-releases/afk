import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { recordBrowserError } from "@/lib/store/bound/browser-errors";
import { noteBrowserFlag } from "@/lib/store/bound/browser-flags";
import { createClient } from "@/lib/store/bound/clients";
import { connection } from "@/lib/store/bound/connection";
import { createCredential, lapseTodoCredentials } from "@/lib/store/bound/credentials";
import { addSlide, answerSlide, reachSittingEnd, createDeck, currentDeckForProduct, listSlidesForDeck, joinAssembly, settleAssemblyOnRest, getSlide, placeInSitting, holdCurrentDeck, hasHeldDeck } from "@/lib/store/bound/decks";
import { deferQuestion, answerDeferredQuestion, markDeferredTold } from "@/lib/store/bound/deferred-questions";
import { putDeliveryTarget } from "@/lib/store/bound/deliveries";
import { createDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { createEpic, getEpic, milestoneOfEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { upsertExpiry } from "@/lib/store/bound/expiries";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { listOpenHolds, setTodoHold, createProduct, createProductRepo, sendBackAsk, getProduct, getTodo, setProductRole, setTodoIced, setTodoOnActivity, setTodoSurfacesOn, listTodosForProduct, setTodoAcceptance, listOpenWork, setTodoRest, setTodoWait, todoWaitOf, restoreTodoWait } from "@/lib/store/bound/products";
import { listPlacements, placeRow, roadmapPositions, setMilestone, setRowIced } from "@/lib/store/bound/roadmap";
import { appendSessionEvent, createSession, getSession, mintSessionRef, productManagerActivity, listSessionsFor } from "@/lib/store/bound/sessions";
import { fileHold, createTodo, setTodoState, updateTodo } from "@/lib/store/bound/todo-writes";
import { putDeclaredTool, getDeclaredTool, listToolCalls } from "@/lib/store/bound/tools";
import { columnFor } from "@/lib/activity";
import { todoHistoryPage } from "@/lib/store/bound/todo-history";
import { SLIDE_LINE_MAX, SLIDE_POINTS_MAX, SLIDE_POINT_MAX, SLIDE_TITLE_MAX } from "@/lib/domain/demo-deck";
import { BY_HUMAN } from "@/lib/domain/todos";
import { grantedTools, productSurface, productTools } from "@/lib/harness-mcp";
import { closeScreen, notePodPages } from "@/lib/screens";
import { KEPT_RUNNING_LINE } from "@/lib/tools/rest";
import { ANSWERS_READ, NOTHING_STORED_WAITS } from "@/lib/tools/wait-inputs";
import { takenFrame } from "@/lib/engine-taken";
import { JOB_PROFILE } from "@/lib/job-profiles";
import type { VerifyKind } from "@/lib/verify-rounds";
import { AGENDA_ANSWER_MAX, AGENDA_DECISION_MAX } from "@/lib/tools/agenda";
import type { DoSessionHooks } from "@/lib/session-channels";
import { TODO_BODY_MAX, TODO_TITLE_MAX } from "./tools/catalogue";
import { strictSchema } from "./harness-tool";

import { heldAnswers } from "./held-answers";
import { KEY_VAULT_REFUSAL } from "./holds";
import { clientDocsTools, docsTools } from "./tools/surfaces";
import type { HarnessTool, TextTool } from "./harness-tool";
import type { DeclaredToolSpec } from "./domain/declared-tools";
import { productTools as toolsView } from "./tool-call-view";
import { alone, decisionStanding, DECISION_WORDS, needTakingDecision, queue, rowKeyOf } from "./order-testing";
import { ADMIN_KEY_NOTE } from "./tools/ops-manager";
import {
  HEADER_MAX,
  OPTION_DESCRIPTION_MAX,
  OPTION_LABEL_MAX,
  QUESTION_MAX,
} from "./tools/questions";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * The tools a session holds on itself, and why the difference between a todo
 * session's and an exploration's is drawn where it is.
 *
 * A finish acts on the session rather than on the store, so it cannot be
 * built from ids the way every other tool here is — it arrives as a hook from
 * whoever spawned the session. A Do holds a second, the column its card is in,
 * which nothing else is offered: a Chat has no card of its own, and an
 * exploration has no todo. An exploration holds the finish alone, and a name it
 * can give itself (AFK-175).
 */

async function surface(hooks?: DoSessionHooks): Promise<HarnessTool[]> {
  const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
  return await productTools(product.id, "some-session-id", hooks ? "some-todo-id" : undefined, { hooks });
}

// Every tool this file exercises returns prose; `read_asset`, the one
// that does not, has its own suite.
function tool(tools: HarnessTool[], name: string): TextTool | undefined {
  return tools.find((t) => t.name === name) as TextTool | undefined;
}

function spyHooks() {
  return { finish: vi.fn(), speaker: () => null, holdsCard: true } satisfies DoSessionHooks;
}

/* AFK-574. With `set_stage` gone, the card is what marks a Do's surface:
   only the session that holds a card may rest it on the clock or on an
   event. A Chat on a todo and an exploration hold no card, so neither is
   handed either wait — and `set_stage` itself is served to no one. */
/* AFK-10253: query_history is served only where the hub names a connection
   for the seat's role, read as the session starts; read_session reads the
   store itself, so it stays either way. */
describe("query_history where the hub names no connection for it", () => {
  afterEach(() => vi.unstubAllEnvs());
  const names = (tools: HarnessTool[]) => new Set(tools.map((t) => t.name));

  it("is not served to an exploration, which keeps read_session, and is served from the next session once the hub names one", async () => {
    const product = await createProduct(`History ${Math.random().toString(36).slice(2)}`);
    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "");
    const off = names(await productTools(product.id, (await createSession("product", product.id, "Before")).id));
    expect(off.has("query_history")).toBe(false);
    expect(off.has("read_session")).toBe(true);
    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "postgres://history@replica.invalid/afk");
    const on = names(await productTools(product.id, (await createSession("product", product.id, "After")).id));
    expect(on.has("query_history")).toBe(true);
    expect(on.has("read_session")).toBe(true);
  });

  it("reads the platform role's connection on afk's own product, and the scoped role's elsewhere", async () => {
    const afk = await createProduct(`History afk ${Math.random().toString(36).slice(2)}`);
    vi.stubEnv("AFK_HISTORY_PLATFORM", (await getProduct(afk.id))!.slug!);
    vi.stubEnv("AFK_HISTORY_DB", "");
    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "postgres://history@replica.invalid/afk");
    const explorer = await createSession("product", afk.id, "An exploration on afk");
    expect(names(await productTools(afk.id, explorer.id)).has("query_history")).toBe(false);
    vi.stubEnv("AFK_HISTORY_DB", "postgres://history@replica.invalid/afk");
    expect(names(await productTools(afk.id, explorer.id)).has("query_history")).toBe(true);
  });

  it("is left out of a seat marked historyOff, and of nothing else", async () => {
    const product = await createProduct(`History seat ${Math.random().toString(36).slice(2)}`);
    const seat = { productId: product.id, sessionId: "probe-history", job: "explore" as const, rolesOn: [] };
    const on = names(await productSurface(seat));
    const off = names(await productSurface({ ...seat, historyOff: true }));
    expect(on.has("query_history")).toBe(true);
    expect([...on].filter((n) => !off.has(n))).toEqual(["query_history"]);
  });

  /* AFK-10522: the transcript review's picks say to read a stretch with the tool the seat is served. */
  it("has read_transcript_picks name read_session for a security lead's seat marked historyOff, and query_history otherwise", async () => {
    const product = await createProduct(`History lead ${Math.random().toString(36).slice(2)}`);
    const seat = { productId: product.id, sessionId: "probe-lead", job: "security_lead" as const, rolesOn: ["security_lead" as const] };
    const picks = async (historyOff: boolean) => tool(await grantedTools("security-lead", { ...seat, historyOff }), "read_transcript_picks")!.description;
    const [served, off] = [await picks(false), await picks(true)];
    expect(served).toContain("Read a stretch with query_history, `WHERE session_id = '<sessionId>' AND seq BETWEEN <fromSeq> AND <toSeq>`");
    expect(served).not.toContain("read_session");
    expect(off).toContain("Read a stretch with read_session on its session, paging back with `before` until its items reach the stretch's `fromSeq`");
    expect(off).not.toContain("query_history");
  });
});

/* AFK-1746: a Verify reviews read only and returns. It holds the reads and
   record_verify, and none of what a Do or an exploration writes with, even
   handed every channel. */
describe("a Verify's tools", () => {
  it("are the reads and record_verify alone", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const tools = await productSurface(
      { productId: product.id, sessionId: "probe-verify", job: "verify", rolesOn: [] },
      { hooks: { answerQuestions: vi.fn(), answerStale: vi.fn() }, ask: vi.fn() as never, command: vi.fn() as never },
    );
    for (const name of ["record_verify", "read_todo", "read_doc", "doc_history", "read_design"]) expect(tool(tools, name)).toBeDefined();
    // History is read by a Verify on afk alone (AFK-2567).
    expect(tool(tools, "query_history")).toBeUndefined();
    const onAfk = await productSurface({ productId: product.id, sessionId: "probe-verify", job: "verify", rolesOn: [], platform: true }, { hooks: { answerQuestions: vi.fn(), answerStale: vi.fn() } });
    expect(tool(onAfk, "query_history")).toBeDefined();
    for (const name of ["close_todo", "add_todo", "update_todo", "land", "deliver", "ask_questions", "wait_for", "create_doc", "edit_doc"]) {
      expect(tool(tools, name)).toBeUndefined();
    }
    expect(tool(await surface(), "record_verify")).toBeUndefined();
  });
  /* AFK-2008 (AFK-1988's finding): the surface is applied after every grant's tools are built, so a renamed tool would drop out of it silently. Every name it lists is one a grant serves a Verify. */
  it("serves every name its profile's surface lists", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    // On afk, where a Verify reads history too (AFK-2567).
    // A change's Verify, the widest: a plan's or a range's is served the same less pinned_copy, whose call refuses them (AFK-6332).
    const served = async (verifyKind: VerifyKind) =>
      new Set((await productSurface({ productId: product.id, sessionId: "probe-verify", job: "verify", rolesOn: [], platform: true, verifyKind }, { hooks: { answerQuestions: vi.fn(), answerStale: vi.fn() } })).map((t) => t.name));
    const change = await served("change");
    expect([...JOB_PROFILE.verify.surface!].filter((name) => !change.has(name))).toEqual([]);
    expect(change).toEqual(new Set(JOB_PROFILE.verify.surface));
    const lessCopy = new Set([...JOB_PROFILE.verify.surface!].filter((name) => name !== "pinned_copy"));
    for (const kind of ["plan", "range"] as const) expect(await served(kind)).toEqual(lessCopy);
  });
});

describe("the wait tools", () => {
  it("are offered to a Do session, and set_stage is not", async () => {
    const tools = await surface(spyHooks());
    expect(tool(tools, "rest_until")).toBeDefined();
    expect(tool(tools, "wait_for")).toBeDefined();
    expect(tool(tools, "set_stage")).toBeUndefined();
  });

  /* AFK-101: the finish is a Do's alone, so a todo surface built without a
     Do's hands cannot end itself either. */
  it("are not offered to a todo surface without a Do's hands, nor is end_session", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const bare = await productTools(product.id, "some-session-id", "some-todo-id", { hooks: { answerQuestions: vi.fn() } });
    expect(tool(bare, "rest_until")).toBeUndefined();
    expect(tool(bare, "wait_for")).toBeUndefined();
    expect(tool(bare, "end_session")).toBeUndefined();
  });

  it("are not offered to an exploration, even one handed a session's hands", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    for (const tools of [
      await surface(),
      await productTools(product.id, "some-session-id", undefined, { hooks: { answerQuestions: vi.fn() } }),
    ]) {
      expect(tool(tools, "rest_until")).toBeUndefined();
      expect(tool(tools, "wait_for")).toBeUndefined();
      expect(tool(tools, "set_stage")).toBeUndefined();
    }
  });
});

/**
 * AFK-575. A clock rest says what it waits on — the work proving itself, or
 * the outside world — because Activity puts the two in different columns.
 * The schema requires it, so a Do cannot rest without saying.
 */
describe("rest_until's purpose", () => {
  async function onTodo() {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Resting", BY_HUMAN);
    const hooks = spyHooks();
    const rest = tool(await productTools(product.id, "some-session-id", todo.id, { hooks }), "rest_until")!;
    return { todo, hooks, rest };
  }
  const soon = () => new Date(Date.now() + 60 * 60_000).toISOString();

  it("is refused without one, and with anything but proving or blocked, or verifying for a release", async () => {
    const { rest } = await onTodo();
    const parse = (args: object) => strictSchema(rest.schema).safeParse(args).success;
    expect(parse({ at: soon(), why: "the deploy" })).toBe(false);
    expect(parse({ at: soon(), why: "the deploy", for: "waiting" })).toBe(false);
    expect(parse({ at: soon(), why: "the deploy", for: "proving" })).toBe(true);
    // Its old word, taken for a release (ADR 0065, AFK-1747).
    expect(parse({ at: soon(), why: "the deploy", for: "verifying" })).toBe(true);
    expect(parse({ at: soon(), why: "DNS", for: "blocked" })).toBe(true);
  });

  // AFK-5458: a full cell holds a due rest past its time, so the text promises the time as the earliest.
  it("promises a revive from its time, late where admission holds it, and keeps a deadline out of it", async () => {
    const { rest } = await onTodo();
    expect(rest.description).not.toContain("at that time —");
    expect(rest.description).toContain("first tick after that hold lifts");
    expect(rest.description).toContain("never at it");
    expect(rest.description).toContain("A deadline of your own");
  });

  it("stores the purpose beside the rest, the old verifying as proving, and ends the session", async () => {
    const { todo, hooks, rest } = await onTodo();
    await rest.run({ at: soon(), why: "the run count", for: "verifying" } as never);
    expect(await getTodo(todo.id)).toMatchObject({ restWhy: "the run count", restFor: "proving" });
    expect(hooks.finish).toHaveBeenCalled();
  });

  it("is cleared with the rest, by a wait on an event, and by a missed rest", async () => {
    const { todo } = await onTodo();
    const at = soon();
    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "DNS", for: "blocked" });
    expect((await getTodo(todo.id))!.restFor).toBe("blocked");
    await setTodoRest(BY_PLATFORM, todo.id, null);
    expect(await getTodo(todo.id)).toMatchObject({ restAt: null, restFor: null });

    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "DNS", for: "blocked" });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "afk/do/AFK-1" }, why: "word" });
    expect((await getTodo(todo.id))!.restFor).toBeNull();

    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "DNS", for: "blocked" });
    await setTodoRest(BY_PLATFORM, todo.id, { missed: "missed · no Do session to resume" });
    expect((await getTodo(todo.id))!.restFor).toBeNull();
  });

  /* AFK-600: on a todo open work needs, a rest past a day is refused unless
     the Do says that work needs what it waits for; nothing is written and the
     session keeps its turn. */
  it("is refused past a day on a todo an open, un-iced todo needs, unless its dependents need it", async () => {
    const { todo, hooks, rest } = await onTodo();
    const days = new Date(Date.now() + 6 * 24 * 60 * 60_000).toISOString();
    const waiting = await createTodo(todo.productId, "Needs it", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, waiting.ref, todo.ref);

    await expect(Promise.resolve().then(() => rest.run({ at: days, why: "a clean week", for: "verifying" } as never))).rejects.toThrow(
      new RegExp(`${waiting.ref} "Needs it" needs this todo`),
    );
    expect((await getTodo(todo.id))!.restAt).toBeNull();
    expect(hooks.finish).not.toHaveBeenCalled();

    await rest.run({ at: soon(), why: "the run count", for: "verifying" } as never);
    expect((await getTodo(todo.id))!.restAt).not.toBeNull();

    await rest.run({ at: days, why: "a clean week", for: "verifying", dependents_need_it: true } as never);
    expect((await getTodo(todo.id))!.restAt).toBe(days);
  });

  it("rests past a day as before where every dependent is closed or iced", async () => {
    const { todo, rest } = await onTodo();
    const days = new Date(Date.now() + 6 * 24 * 60 * 60_000).toISOString();
    const done = await createTodo(todo.productId, "Done", BY_HUMAN);
    const iced = await createTodo(todo.productId, "Iced", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, done.ref, todo.ref);
    await addTodoNeed(BY_PLATFORM, iced.ref, todo.ref);
    await setTodoState(BY_PLATFORM, done.id, "closed");
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await rest.run({ at: days, why: "a clean week", for: "verifying" } as never);
    expect((await getTodo(todo.id))!.restAt).toBe(days);
  });

  /* AFK-939: a wait on another todo has no horizon to read, so on a todo
     open work needs it is refused outright unless the Do says that work needs
     what it waits for; waits on the work itself are untouched. */
  describe("wait_for on a todo others need", () => {
    async function held() {
      const { todo, hooks } = await onTodo();
      const wait = tool(await productTools(todo.productId, "some-session-id", todo.id, { hooks }), "wait_for")!;
      const waiting = await createTodo(todo.productId, "Needs it", BY_HUMAN);
      await addTodoNeed(BY_PLATFORM, waiting.ref, todo.ref);
      const ask = await createTodo(todo.productId, "The ask", BY_HUMAN);
      return { todo, hooks, wait, waiting, ask };
    }

    it("is refused without dependents_need_it, naming the held todo, with no wait written", async () => {
      const { todo, hooks, wait, waiting, ask } = await held();
      await expect(Promise.resolve().then(() => wait.run({ todo: ask.ref, why: "the reading" } as never))).rejects.toThrow(
        new RegExp(`${waiting.ref} "Needs it" needs this todo.*a wait on ${ask.ref} holds it too`),
      );
      expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
      expect((await needsOf(todo.id)).needs).toEqual([]);
      expect(hooks.finish).not.toHaveBeenCalled();
    });

    it("names the day the target is scheduled for", async () => {
      const { wait, ask } = await held();
      await setTodoSurfacesOn(BY_PLATFORM, ask.id, "2099-01-02");
      await expect(Promise.resolve().then(() => wait.run({ todo: ask.ref, why: "the reading" } as never))).rejects.toThrow(
        new RegExp(`${ask.ref} is scheduled for 2099-01-02`),
      );
    });

    it("is accepted with dependents_need_it: true", async () => {
      const { todo, hooks, wait, ask } = await held();
      await wait.run({ todo: ask.ref, why: "the reading", dependents_need_it: true } as never);
      // A wait on a todo is a need of this one (AFK-1921).
      expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
      expect((await needsOf(todo.id)).needs.map((n) => n.ref)).toEqual([ask.ref]);
      expect(hooks.finish).toHaveBeenCalled();
    });

    it("is accepted where every dependent is closed or iced", async () => {
      const { todo, wait, waiting, ask } = await held();
      const iced = await createTodo(todo.productId, "Iced", BY_HUMAN);
      await addTodoNeed(BY_PLATFORM, iced.ref, todo.ref);
      await setTodoState(BY_PLATFORM, waiting.id, "closed");
      await setTodoIced(BY_PLATFORM, iced.id, true);
      await wait.run({ todo: ask.ref, why: "the reading" } as never);
      expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
    });

    /* AFK-1163: every other kind of wait is held to the same rule, judged
       once the wait is known to be unmet, and told what to do instead. */
    async function deferred(todo: { id: string; productId: string }) {
      const row = await createSession("todo", todo.id, "Do", "do");
      await deferQuestion({ productId: todo.productId, todoId: todo.id, sessionId: row.id, question: "File it?", options: [{ label: "Yes" }, { label: "No" }] });
    }
    const KINDS = [
      {
        kind: "health",
        input: { health: "http://127.0.0.1:9/health", commit: "abcdef1234" },
        said: /a wait on http:\/\/127\.0\.0\.1:9\/health reaching abcdef1 holds it too.*a todo of its own that it does not need/,
        on: { kind: "health", url: "http://127.0.0.1:9/health", commit: "abcdef1234" },
      },
      { kind: "sitting", input: { sitting: true }, setup: deferred, said: /a wait on the user's answer holds it too.*`draft` on its loose_end card/, on: { kind: "card" } },
      {
        kind: "role",
        input: { role: true },
        setup: async () => void vi.spyOn(heldAnswers, "heldWait").mockResolvedValue({ kind: "role", role: "ops manager" }),
        said: /a wait on the ops manager's answer holds it too.*`draft` on its loose_end card/,
        on: { kind: "role", role: "ops manager" },
      },
    ] as const;

    for (const k of KINDS) {
      it(`refuses a ${k.kind} wait without dependents_need_it, saying what to do instead, and takes it with`, async () => {
        const { todo, hooks, wait, waiting } = await held();
        if ("setup" in k) await k.setup(todo);
        try {
          await expect(Promise.resolve().then(() => wait.run({ ...k.input, why: "the proof" } as never))).rejects.toThrow(
            new RegExp(`${waiting.ref} "Needs it" needs this todo.*${k.said.source}.*dependents_need_it: true`),
          );
          expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
          expect(hooks.finish).not.toHaveBeenCalled();
          await wait.run({ ...k.input, why: "the proof", dependents_need_it: true } as never);
          expect((await todoWaitOf(todo.id))?.waitOn).toEqual(k.on);
          expect(hooks.finish).toHaveBeenCalled();
        } finally {
          vi.restoreAllMocks();
        }
      });
    }

    it("says a wait is already met before it says the wait holds anyone", async () => {
      const { wait } = await held();
      await expect(Promise.resolve().then(() => wait.run({ sitting: true, why: "the user's answer" } as never))).rejects.toThrow(
        new RegExp(`^${NOTHING_STORED_WAITS}$`),
      );
    });

    it("takes every kind where nothing open needs this todo", async () => {
      const { todo, hooks } = await onTodo();
      const wait = tool(await productTools(todo.productId, "some-session-id", todo.id, { hooks }), "wait_for")!;
      await wait.run({ written: "the world turns", recheck_on: "2099-01-01", why: "word" } as never);
      expect((await todoWaitOf(todo.id))?.waitOn).toMatchObject({ kind: "written", condition: "the world turns" });
    });
  });

  /* AFK-1013: the user's answer is held out of the Do's running turn, so it
     is no longer open; it is still to come, and the wait parks on it. */
  it("parks on the user's answer held out of this turn, and writes no wait once it has been told", async () => {
    const { todo, hooks } = await onTodo();
    const row = await createSession("todo", todo.id, "Do", "do");
    const wait = tool(await productTools(todo.productId, row.id, todo.id, { hooks }), "wait_for")!;
    const sitting = async () => await wait.run({ sitting: true, why: "the user's answer" } as never);
    const q = await deferQuestion({
      productId: todo.productId,
      todoId: todo.id,
      sessionId: row.id,
      question: "Run the prune?",
      options: [{ label: "Yes" }, { label: "No" }],
    });
    await answerDeferredQuestion(q.id, ["Yes"], null);
    await sitting();
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "card" });
    expect(hooks.finish).toHaveBeenCalled();
    await setTodoRest(BY_PLATFORM, todo.id, null);

    // AFK-15345: told in a message its engine has yet to take, then read.
    await markDeferredTold(q.id, row.id, "the-message");
    await expect(sitting()).rejects.toThrow(/^the user has answered what you stored \("Run the prune\?"\), and you have not read the answer yet: .*End your turn now, with no wait\./);
    expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
    await appendSessionEvent(row.id, "sdk", takenFrame("the-message"));
    await expect(sitting()).rejects.toThrow(new RegExp(`^${ANSWERS_READ}$`));
  });

  /* AFK-10488: a park would end the pod and its browser with it. */
  it("leaves a Do whose browser shows a page running on its stored Question, writing no wait", async () => {
    const { todo, hooks } = await onTodo();
    const row = await createSession("todo", todo.id, "Do", "do");
    const wait = tool(await productTools(todo.productId, row.id, todo.id, { hooks }), "wait_for")!;
    await deferQuestion({ productId: todo.productId, todoId: todo.id, sessionId: row.id, question: "Signed in?", options: [{ label: "Yes" }, { label: "No" }] });
    notePodPages(row.id, [{ id: "p1", type: "page", url: "https://example.test/", title: "Example" }]);
    try {
      expect(JSON.parse(await wait.run({ sitting: true, why: "the user's sign-in" } as never))).toMatchObject({ running: true, notice: KEPT_RUNNING_LINE });
      expect(KEPT_RUNNING_LINE).toContain("End your turn now: their answer reaches you here as a message");
      expect(KEPT_RUNNING_LINE).toContain("your browser calls wait until they hand it back");
      expect(KEPT_RUNNING_LINE).toContain("you are parked on the Question as any Do is, and their answer revives you");
      expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();

      // Its last page closed, it parks as any Do does.
      notePodPages(row.id, []);
      await wait.run({ sitting: true, why: "the user's sign-in" } as never);
      expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "card" });
    } finally {
      closeScreen(row.id);
    }
  });

  it("is put back with the rest when a revive never comes up (AFK-548)", async () => {
    const { todo } = await onTodo();
    await setTodoRest(BY_PLATFORM, todo.id, { at: soon(), why: "the assembly", for: "proving" });
    const wait = (await todoWaitOf(todo.id))!;
    await setTodoRest(BY_PLATFORM, todo.id, null);
    await restoreTodoWait(BY_PLATFORM, todo.id, wait);
    expect((await getTodo(todo.id))!.restFor).toBe("proving");
  });
});

/**
 * The tool a grill declares its decisions with (AFK-65). Unlike the two
 * above it is offered everywhere the harness surface is, because the surface
 * that renders it — the session pane — is the same at both altitudes, and a
 * freeform product session grills as hard as a todo one does.
 *
 * It holds nothing. The call is the record: the browser reads the agenda back
 * out of the transcript, so what the body has to get right is only the
 * summary it hands the agent, which is how the agent knows the list it just
 * sent was read the way it meant it.
 */
/**
 * AFK-175. An exploration read *needs you* at every idle turn, whether it had
 * stopped to ask or had nothing left to say, because nothing let it finish;
 * and its name was its prompt's first sixty characters, because nothing
 * renamed a session. Both surfaces an exploration runs on now serve the two.
 */
describe("an exploration's name", () => {
  const suffix = () => Math.random().toString(36).slice(2);

  async function anExploration() {
    const product = await createProduct(`Exploring ${suffix()}`);
    const session = await createSession("product", product.id, "Why do yielding explorations feel …");
    return { session, tools: await productTools(product.id, session.id, undefined, { hooks: { answerQuestions: vi.fn() } }) };
  }

  it("is offered to an exploration on the product", async () => {
    const { tools } = await anExploration();
    expect(tool(tools, "set_title")).toBeDefined();
  });

  /* A todo session is named for its todo by the platform, and its title is
     what the board's history pills and the sessions list read. */
  it("offers no name to a session on a todo", async () => {
    expect(tool(await surface(spyHooks()), "set_title")).toBeUndefined();
  });

  it("rewrites the session's title, and echoes it back", async () => {
    const { session, tools } = await anExploration();
    const result = await tool(tools, "set_title")!.run({
      title: "Explorations as containers",
    } as never);
    expect((await getSession(session.id))!.title).toBe("Explorations as containers");
    expect(JSON.parse(result)).toEqual({ title: "Explorations as containers" });
  });

  /* The user's call at the grilling: a name is capped as a todo's title is,
     through the same schema, rather than with a number of its own to drift. */
  it("caps a name exactly as add_todo caps a title", async () => {
    const title = tool((await anExploration()).tools, "set_title")!.schema.title as z.ZodString;
    expect(title.safeParse("x".repeat(TODO_TITLE_MAX)).success).toBe(true);
    expect(title.safeParse("x".repeat(TODO_TITLE_MAX + 1)).success).toBe(false);
    expect(title.safeParse("").success).toBe(false);
  });

  /* AFK-207: the pill is the epic's, so a session names itself and no
     longer chips itself — the name is the whole call, and required. */
  it("takes a title and nothing else", async () => {
    const setTitle = tool((await anExploration()).tools, "set_title")!;
    expect(Object.keys(setTitle.schema)).toEqual(["title"]);
    expect((setTitle.schema.title as z.ZodType).safeParse(undefined).success).toBe(false);
  });

  it("says which session it could not find", async () => {
    const product = await createProduct(`Exploring ${suffix()}`);
    const setTitle = tool(await productTools(product.id, "no-such-session"), "set_title")!;
    await expect(
      Promise.resolve().then(() => setTitle.run({ title: "A name" } as never)),
    ).rejects.toThrow("no session no-such-session");
  });

  /* AFK-265, ADR 0033: an exploration had a finish beside its name until the
     rest verdict made the declaration redundant, and worse than redundant —
     over all 120 `end_session` calls in the log the two agreed 94 times in
     104, and eight of the ten disagreements were a session ending itself with
     an ask still open. The platform ends it now, from the verdict and after a
     hold, and no surface above a todo offers the tool. */
  it("offers no finish, at either altitude an exploration runs", async () => {
    const product = await createProduct(`Exploring ${suffix()}`);
    const client = await createClient(`Exploring ${suffix()}`);
    const clientSession = await createSession("client", client.id, "What is a preamble?");
    for (const tools of [
      (await anExploration()).tools,
      await productTools(product.id, "some-session-id"),
      clientDocsTools(client.id, clientSession.id, { answerQuestions: vi.fn() }),
    ]) {
      expect(tool(tools, "end_session")).toBeUndefined();
    }
  });

  /* A client's exploration names itself as a product's does. */
  it("is the client surface's too, wherever there is a session", async () => {
    const client = await createClient(`Exploring ${suffix()}`);
    const session = await createSession("client", client.id, "What is a preamble?");
    const tools = clientDocsTools(client.id, session.id, { answerQuestions: vi.fn() });

    await tool(tools, "set_title")!.run({ title: "Preambles, explained" } as never);

    expect((await getSession(session.id))!.title).toBe("Preambles, explained");
    expect(tool(clientDocsTools(client.id), "set_title")).toBeUndefined();
  });
});

/**
 * AFK-207: an exploration makes epics and writes membership; nothing else
 * does. `create_epic` and `update_epic` are its own, and `epic` on
 * `add_todo` and `update_todo` is served only where it is working.
 */
describe("epics, from an exploration", () => {
  const suffix = () => Math.random().toString(36).slice(2);

  async function anExploration() {
    const product = await createProduct(`Epics ${suffix()}`);
    const session = await createSession("product", product.id, "Group the work");
    return { product, session, tools: await productTools(product.id, session.id, undefined, { hooks: { answerQuestions: vi.fn() } }) };
  }

  it("makes an epic homed on its own product, recording who made it", async () => {
    const { product, session, tools } = await anExploration();
    const made = JSON.parse(
      await tool(tools, "create_epic")!.run({ title: "Epics as things", label: "  Epics " } as never),
    );
    const epic = (await getEpic(made.ref))!;
    expect(made).toEqual({ ref: epic.ref, id: epic.id, title: "Epics as things", label: "Epics" });
    expect(epic.productId).toBe(product.id);
    expect(epic.creatorSessionId).toBe(session.id);
  });

  it("homes it on another product when one is named, and refuses an unknown one", async () => {
    const { tools } = await anExploration();
    const other = await createProduct(`Elsewhere ${suffix()}`);
    const made = JSON.parse(
      await tool(tools, "create_epic")!.run({ title: "Over there", product_id: other.id } as never),
    );
    expect((await getEpic(made.ref))!.productId).toBe(other.id);
    await expect(
      Promise.resolve().then(() =>
        tool(tools, "create_epic")!.run({ title: "Nowhere", product_id: "nope" } as never),
      ),
    ).rejects.toThrow("no product nope");
  });

  /* A client has no product of its own, so the home is required there. */
  it("makes a client exploration name the product", async () => {
    const client = await createClient(`Epics ${suffix()}`);
    const session = await createSession("client", client.id, "Across products");
    const tools = clientDocsTools(client.id, session.id);
    const create = tool(tools, "create_epic")!;
    expect((create.schema.product_id as z.ZodType).safeParse(undefined).success).toBe(false);
    // One of its own client's products: homing an epic is a write there (AFK-993).
    const product = await createProduct(`Home ${suffix()}`, { clientId: client.id });
    const made = JSON.parse(await create.run({ title: "Client-drawn", product_id: product.id } as never));
    expect((await getEpic(made.ref))!.productId).toBe(product.id);
    expect(tool(tools, "update_epic")).toBeDefined();
    expect(tool(clientDocsTools(client.id), "create_epic")).toBeUndefined();
  });

  it("writes any epic's words, and refuses a call that changes nothing", async () => {
    const { tools } = await anExploration();
    const made = JSON.parse(await tool((await anExploration()).tools, "create_epic")!.run({ title: "Theirs", label: "Old" } as never));
    const update = tool(tools, "update_epic")!;
    const result = JSON.parse(
      await update.run({ epic: made.ref.toLowerCase(), title: "Renamed", label: "", body: "Why." } as never),
    );
    expect(result).toEqual({ ref: made.ref, id: made.id, title: "Renamed" });
    const epic = (await getEpic(made.id))!;
    expect(epic.label).toBeNull();
    expect(epic.body).toBe("Why.");
    await expect(
      Promise.resolve().then(() => update.run({ epic: made.ref } as never)),
    ).rejects.toThrow("nothing to update");
  });

  it("files a todo into an epic, and moves it out with update_todo", async () => {
    const { product, tools } = await anExploration();
    const epic = JSON.parse(await tool(tools, "create_epic")!.run({ title: "Group" } as never));
    const filed = JSON.parse(
      await tool(tools, "add_todo")!.run({ title: "A member", epic: epic.ref } as never),
    );
    expect(filed.epic).toBe(epic.ref);
    expect((await getTodo(filed.ref))!.epicId).toBe(epic.id);

    const loose = await createTodo(product.id, "Found on the way", BY_HUMAN);
    const update = tool(tools, "update_todo")!;
    expect(JSON.parse(await update.run({ todo_id: loose.ref, epic: epic.ref } as never)).epic).toBe(epic.ref);
    expect((await getTodo(loose.id))!.epicId).toBe(epic.id);
    expect(JSON.parse(await update.run({ todo_id: loose.ref, epic: null } as never)).epic).toBeNull();
    expect((await getTodo(loose.id))!.epicId).toBeNull();
  });

  /* A bad ref files nothing, and says what it named instead. */
  it("refuses a ref that names a todo, an exploration, or nothing", async () => {
    const { product, tools } = await anExploration();
    const todo = await createTodo(product.id, "Not a group", BY_HUMAN);
    const explorer = await createSession("product", product.id, "Another");
    const ref = (await mintSessionRef(explorer.id))!;
    const add = tool(tools, "add_todo")!;
    for (const [epic, says] of [
      [todo.ref, "is a todo, not an epic"],
      [ref, "is an exploration, not an epic"],
      ["ZZZ-999999", "no epic ZZZ-999999"],
    ]) {
      await expect(
        Promise.resolve().then(() => add.run({ title: `Filed into ${epic}`, epic } as never)),
      ).rejects.toThrow(says);
    }
    await expect(
      Promise.resolve().then(() =>
        tool(tools, "update_todo")!.run({ todo_id: todo.ref, epic: ref } as never),
      ),
    ).rejects.toThrow("is an exploration, not an epic");
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const leadRef = (await mintSessionRef(lead.id))!;
    await expect(
      Promise.resolve().then(() =>
        tool(tools, "update_todo")!.run({ todo_id: todo.ref, epic: leadRef } as never),
      ),
    ).rejects.toThrow("is the delivery lead's session, not an epic");
  });

  /* AFK-2929: found work goes to upkeep. AFK-1317 let a Do, a role and the
     front door set a todo's epic, and 238 todos of found work went straight
     into placed epics in six days, so only an exploration and the product
     manager put a todo into one now. Taking one out stays anybody's. */
  it("refuses a Do's, a role's and the front door's epic, saying where found work goes, and takes their epic: null", async () => {
    const { product, tools: exploring } = await anExploration();
    const epic = JSON.parse(await tool(exploring, "create_epic")!.run({ title: "Group" } as never));
    const on = await createTodo(product.id, "The Do's own", BY_HUMAN);
    const doSession = await createSession("todo", on.id, "Do", "do");
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const surfaces = [
      await productTools(product.id, doSession.id, on.id, { hooks: spyHooks() }),
      await productTools(product.id, role.id, undefined, { hooks: { answerQuestions: vi.fn() } }),
      docsTools,
    ];
    for (const tools of surfaces) {
      expect(tool(tools, "create_epic")).toBeUndefined();
      const add = tool(tools, "add_todo")!;
      await expect(
        Promise.resolve().then(() => add.run({ title: "Found on the way", epic: epic.ref, product_id: product.id } as never)),
      ).rejects.toThrow(/only an exploration or the product manager puts a todo into an epic: what you found goes in no epic, so to upkeep/);
      const member = await createTodo(product.id, "In the epic", BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, member.id, epic.id);
      const update = tool(tools, "update_todo")!;
      await expect(
        Promise.resolve().then(() => update.run({ todo_id: member.ref, epic: epic.ref } as never)),
      ).rejects.toThrow(/to upkeep/);
      expect(JSON.parse(await update.run({ todo_id: member.ref, epic: null } as never)).epic).toBeNull();
      expect((await getTodo(member.id))!.epicId).toBeNull();
    }
    expect((await listTodosForProduct(product.id)).filter((t) => t.title === "Found on the way")).toEqual([]);
  });

  /* D1 of AFK-2908's plan: the product manager plans as an exploration does. */
  it("lets the product manager make an epic and file into it", async () => {
    const product = await createProduct(`PM epics ${suffix()}`);
    const pm = await createSession("product", product.id, "Product manager", "product_manager");
    const tools = await productTools(product.id, pm.id, undefined, { hooks: { answerQuestions: vi.fn() } });
    const epic = JSON.parse(await tool(tools, "create_epic")!.run({ title: "The proposal's build" } as never));
    const filed = JSON.parse(await tool(tools, "add_todo")!.run({ title: "A slice", epic: epic.ref } as never));
    expect((await getTodo(filed.ref))!.epicId).toBe(epic.id);
  });
});

describe("end_session's stop", () => {
  /**
   * A real todo, marked, with the surface built on it — `stop` writes to the
   * store, so this one cannot be probed with a placeholder id.
   */
  async function onTheLine() {
    const product = await createProduct(`Line ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "On the line", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const hooks = spyHooks();
    return { todo, hooks, tools: await productTools(product.id, "s1", todo.id, { hooks }) };
  }

  /* The whole reason it is a flag on the tool that already ends the session
     rather than a seventh tool: a `leave_activity` tool's description would be
     a permanent cost in every todo session, including the ones never on the
     line — and it would allow a todo to come off Activity without ending,
     which nothing has asked for. */
  it("clears the mark and ends, in that order", async () => {
    const { todo } = await onTheLine();
    const hooks = { ...spyHooks(), speaker: () => ({ id: "person:ada", name: "Ada" }) };
    const tools = await productTools(todo.productId, "s1", todo.id, { hooks });
    await tool(tools, "end_session")!.run({ stop: true } as never);
    expect((await getTodo(todo.id))!.onActivityAt).toBeNull();
    expect(hooks.finish).toHaveBeenCalledTimes(1);
  });

  /* AFK-5677: the history names the Do as who stopped it, and keeps the
     person it stopped on the word of in the stop's value. */
  it("records the stop in the todo's history, by the session, holding the speaker", async () => {
    const { todo } = await onTheLine();
    const ada = { id: "person:ada", name: "Ada" };
    const tools = await productTools(todo.productId, "s-told", todo.id, { hooks: { ...spyHooks(), speaker: () => ada } });
    await tool(tools, "end_session")!.run({ stop: true } as never);
    const [stop] = (await todoHistoryPage(todo.id)).entries.filter((e) => e.field === "stopped_at");
    expect(stop).toMatchObject({ before: null, after: { person: ada }, by: { kind: "session", sessionId: "s-told" } });
  });

  /* Absent or false leaves the card where it is — which is exactly what this
     tool did before it took an argument, and is how a session parks its todo
     (AFK-145). */
  it("leaves the todo on Activity when the flag is absent", async () => {
    const { todo } = await onTheLine();
    const hooks = { ...spyHooks(), speaker: () => ({ id: "person:ada", name: "Ada" }) };
    const tools = await productTools(todo.productId, "s1", todo.id, { hooks });
    await tool(tools, "end_session")!.run({} as never);
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
    expect(hooks.finish).toHaveBeenCalledTimes(1);
  });

  it("says so in the result, so the agent knows the card came off", async () => {
    const { todo } = await onTheLine();
    const ada = { id: "person:ada", name: "Ada" };
    const told = await productTools(todo.productId, "s-said", todo.id, { hooks: { ...spyHooks(), speaker: () => ada } });
    expect(JSON.parse(await tool(told, "end_session")!.run({ stop: true } as never))).toEqual({
      ending: true,
      leftActivity: true,
      stopped: true,
    });
    const { todo: other } = await onTheLine();
    const second = await productTools(other.productId, "s-said", other.id, { hooks: { ...spyHooks(), speaker: () => ada } });
    expect(JSON.parse(await tool(second, "end_session")!.run({} as never))).toEqual({ ending: true });
  });

  /* AFK-8017: no person typed into the turn, so the word came from another
     session. A stop would hold the todo in the name of nobody who meant it,
     and a take-off with no stop would restart a Do at once, so it parks. */
  it("parks the card with no stop where no person typed into the turn", async () => {
    const { todo, hooks, tools } = await onTheLine();
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() + 3_600_000).toISOString(), why: "DNS", for: "blocked" });
    const answer = JSON.parse(await tool(tools, "end_session")!.run({ stop: true } as never));
    const after = (await getTodo(todo.id))!;
    expect(after.onActivityAt).not.toBeNull();
    expect(after.stoppedAt).toBeNull();
    expect(after.stoppedBy).toBeNull();
    expect((await todoHistoryPage(todo.id)).entries.filter((e) => e.field === "stopped_at")).toEqual([]);
    expect(answer).toEqual({ ending: true, parked: true, stopped: false, note: expect.stringContaining("no person typed into this turn to ask for the stop") });
    expect(answer.note).toContain("A Do told to hold its todo parks with `wait_for`");
    expect(hooks.finish).toHaveBeenCalledTimes(1);
  });

  it("stops the todo in the name of the person who typed into the turn", async () => {
    const { todo } = await onTheLine();
    const ada = { id: "person:ada", name: "Ada" };
    const tools = await productTools(todo.productId, "s-ada", todo.id, { hooks: { ...spyHooks(), speaker: () => ada } });
    await tool(tools, "end_session")!.run({ stop: true } as never);
    const after = (await getTodo(todo.id))!;
    expect(after.stoppedAt).not.toBeNull();
    expect(after.stoppedBy).toEqual(ada);
  });

  /* AFK-7134: AFK-6278's Do ended itself on two needs another session wrote,
     with nobody in its turn, and sat in the Inbox for 16 hours with nothing
     to wake it. So with nobody in the turn the end parks on those needs, or
     is refused where nothing would wake it. */
  describe("with no person in the turn", () => {
    async function needing(...titles: string[]) {
      const line = await onTheLine();
      const needs = [];
      for (const title of titles) {
        const need = await createTodo(line.todo.productId, title, BY_HUMAN);
        await addTodoNeed(BY_PLATFORM, line.todo.id, need.id);
        needs.push(need);
      }
      return { ...line, needs };
    }

    for (const stop of [false, true]) {
      it(`parks on the open needs written since the card went on Activity${stop ? ", with stop" : ""}, naming each`, async () => {
        const { todo, hooks, tools, needs } = await needing("First", "Second");
        const answer = JSON.parse(await tool(tools, "end_session")!.run((stop ? { stop } : {}) as never));
        const refs = needs.map((n) => n.ref);
        expect(answer.parkedOn).toEqual(refs);
        expect(answer.note).toBe(`Parked on ${refs[0]} and ${refs[1]}, written onto this todo since its card went on Activity: the platform revives this session once each closes as done, or at once, to re-plan, if one closes as won't do.`);
        const after = (await getTodo(todo.id))!;
        expect(after.waitOn).toEqual({ kind: "needs" });
        expect(after.restWhy).toBe(`Needs ${refs[0]} and ${refs[1]}`);
        expect(after.onActivityAt).not.toBeNull();
        expect(after.stoppedAt).toBeNull();
        expect(hooks.finish).toHaveBeenCalledTimes(1);
      });

      it(`is refused where the todo holds no open need, wait or rest${stop ? ", with stop" : ""}`, async () => {
        const { todo, hooks, tools } = await needing();
        const met = await createTodo(todo.productId, "Met", BY_HUMAN);
        await addTodoNeed(BY_PLATFORM, todo.id, met.id);
        await setTodoState(BY_PLATFORM, met.id, "closed", "done");
        await expect(Promise.resolve().then(() => tool(tools, "end_session")!.run((stop ? { stop } : {}) as never))).rejects.toThrow(
          `Nothing would wake this session, so it carries on. You are working ${todo.ref} "On the line"`,
        );
        const after = (await getTodo(todo.id))!;
        expect(after.waitOn).toBeNull();
        expect(after.onActivityAt).not.toBeNull();
        expect(hooks.finish).not.toHaveBeenCalled();
      });
    }

    it("keeps a wait the todo already holds, and ends", async () => {
      const { todo, hooks, tools } = await needing("Open");
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "afk/do/AFK-1" }, why: "word" });
      expect(JSON.parse(await tool(tools, "end_session")!.run({} as never))).toEqual({ ending: true });
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "session", name: "afk/do/AFK-1" });
      expect(hooks.finish).toHaveBeenCalledTimes(1);
    });

    it("is refused where a need closed as won't do, as wait_for is", async () => {
      const { todo, hooks, tools, needs } = await needing("Open", "Dropped");
      await setTodoState(BY_PLATFORM, needs[1].id, "closed", "wont_do");
      await expect(Promise.resolve().then(() => tool(tools, "end_session")!.run({} as never))).rejects.toThrow(/closed as won't do/);
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
      expect(hooks.finish).not.toHaveBeenCalled();
    });

    it("is refused where todos need this one, as an update_todo park is", async () => {
      const { todo, hooks, tools } = await needing("Open");
      const behind = await createTodo(todo.productId, "Behind", BY_HUMAN);
      await addTodoNeed(BY_PLATFORM, behind.id, todo.id);
      await expect(Promise.resolve().then(() => tool(tools, "end_session")!.run({} as never))).rejects.toThrow(
        /call update_todo \(restating this todo's needs\) again with dependents_need_it: true/,
      );
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
      expect(hooks.finish).not.toHaveBeenCalled();
    });
  });

  it("ends as it did, writing no wait, where a person typed into the turn", async () => {
    const { todo } = await onTheLine();
    const hooks = { ...spyHooks(), speaker: () => ({ id: "person:ada", name: "Ada" }) };
    const tools = await productTools(todo.productId, "s-ada", todo.id, { hooks });
    expect(JSON.parse(await tool(tools, "end_session")!.run({} as never))).toEqual({ ending: true });
    expect((await getTodo(todo.id))!.waitOn).toBeNull();
    expect(hooks.finish).toHaveBeenCalledTimes(1);
  });

  it("says in its description when it stops a todo and when it doesn't, and names a wait as the hold", async () => {
    const { tools } = await onTheLine();
    const stop = (tool(tools, "end_session")!.schema.stop as z.ZodType).description;
    expect(stop).toContain("Where a person typed into this turn, the todo comes off stopped in their name");
    expect(stop).toContain("Where none did, as when another session's answer told you, nothing is stopped: the call parks the card");
    expect(stop).toContain("A Do holds its todo with `wait_for`");
    expect(tool(tools, "end_session")!.description).toContain("with none of these the call is refused, since nothing would wake you");
  });
});

describe("set_agenda", () => {
  it("is offered at both altitudes", async () => {
    expect(tool(await surface(), "set_agenda")).toBeDefined();
    expect(tool(await surface(spyHooks()), "set_agenda")).toBeDefined();
  });

  it("counts the settled ones and names the one being asked", async () => {
    const result = await tool(await surface(), "set_agenda")!.run({
      decisions: [
        { decision: "Mechanism", answer: "A harness tool plus a surface" },
        { decision: "Tool shape", answer: "Whole list, answer marks settled" },
        { decision: "Where the state lives" },
        { decision: "How much of the design" },
      ],
    } as never);

    expect(JSON.parse(result)).toEqual({
      settled: 2,
      of: 4,
      asking: "Where the state lives",
    });
  });

  /* The end of a grill, which is what takes the strip off screen. */
  it("says nothing is being asked once every decision carries an answer", async () => {
    const result = await tool(await surface(), "set_agenda")!.run({
      decisions: [{ decision: "Mechanism", answer: "A harness tool" }],
    } as never);
    expect(JSON.parse(result)).toEqual({ settled: 1, of: 1, asking: null });
  });

  const decisions = async () =>
    tool(await surface(), "set_agenda")!.schema.decisions as z.ZodArray<z.ZodTypeAny>;

  /* A decision is the subject, not the question — "Where the state lives",
     not the paragraph that asks about it. The cap is what says so, and these
     four tests are AFK-93's: the first session to use this tool spent two
     rejections and three attempts finding the number, because the schema it
     was handed did not carry it and the refusal named only what it had sent. */
  it("refuses a decision written out as a whole question", async () => {
    const refusal = (await decisions()).safeParse([{ decision: "x".repeat(200) }]);
    expect(refusal.success).toBe(false);
    expect(refusal.error!.issues[0].message).toMatch(/200 characters/);
  });

  it("tells a refused decision the maximum and the overshoot, not just its length", async () => {
    const refusal = (await decisions()).safeParse([{ decision: "x".repeat(200) }]);
    const message = refusal.error!.issues[0].message;
    expect(message).toContain(`max ${AGENDA_DECISION_MAX}`);
    expect(message).toContain(`trim ${200 - AGENDA_DECISION_MAX}`);
  });

  it("caps an answer too, and says so the same way", async () => {
    const refusal = (await decisions()).safeParse([
      { decision: "Mechanism", answer: "x".repeat(300) },
    ]);
    expect(refusal.success).toBe(false);
    expect(refusal.error!.issues[0].message).toContain(`max ${AGENDA_ANSWER_MAX}`);
  });

  /* The one place the agent can read them. An array element's field metadata
     does not survive the SDK's schema conversion — no description reaches it
     and no `maxLength` either — so a cap stated only on the field is a cap
     nobody is told about until they break it. */
  it("states both caps in the tool description, which is what the agent reads", async () => {
    const description = tool(await surface(), "set_agenda")!.description;
    expect(description).toContain(String(AGENDA_DECISION_MAX));
    expect(description).toContain(String(AGENDA_ANSWER_MAX));
  });

  /* AFK-93 measured the round trip a turn of its own costs: 8s of the 25s
     between an answer and the next question, on every question of a grill. */
  it("asks to be sent in the same turn as the question", async () => {
    expect(tool(await surface(), "set_agenda")!.description).toContain("same turn");
  });

  it("refuses an empty list, because declaring nothing is not declaring", async () => {
    expect((await decisions()).safeParse([]).success).toBe(false);
  });
});

/**
 * AFK-92. A session planning around this list weights a todo that is in
 * flight above every other open one — its shape is already being settled, and
 * the rest may never be built — so the list it reads has to say which those
 * are. Liveness is the
 * session manager's to know, and the manager imports this module, so it
 * arrives as an injected function rather than a lookup made here.
 */
describe("list_todos marks what is in flight", () => {
  async function withTodos(inFlight?: (productId: string) => Set<string>) {
    const product = await createProduct(`Flight ${Math.random().toString(36).slice(2)}`);
    const running = await createTodo(product.id, "Being built right now", BY_HUMAN);
    const quiet = await createTodo(product.id, "Nobody is on this", BY_HUMAN);
    const tools = await productTools(product.id, "some-session-id", undefined, { inFlight: inFlight && (async (id) => inFlight(id)) });
    return { running, quiet, tools };
  }

  async function open(tools: HarnessTool[]) {
    return JSON.parse(await tool(tools, "list_todos")!.run({} as never)).open as {
      ref: string;
      inFlight?: boolean;
    }[];
  }

  it("marks the todo with a session on it", async () => {
    const { running, quiet, tools } = await withTodos(() => new Set([running.id]));
    const rows = await open(tools);
    expect(rows.find((r) => r.ref === running.ref)?.inFlight).toBe(true);
    /* Absent rather than false: the quiet row is the common one, and a reader
       should see only what is true of it. */
    expect(rows.find((r) => r.ref === quiet.ref)).not.toHaveProperty("inFlight");
  });

  /* Asked at call time, not at spawn: a surface is built once and read for as
     long as the session lives, and what is in flight changes underneath it. */
  it("asks again on every call", async () => {
    let live = new Set<string>();
    const { running, tools } = await withTodos(() => live);
    expect((await open(tools)).some((r) => r.inFlight)).toBe(false);
    live = new Set([running.id]);
    expect((await open(tools)).some((r) => r.inFlight)).toBe(true);
  });

  /* No injector is the freeform case and every other caller that has no view
     of liveness — the list still answers, with nothing marked. */
  it("marks nothing when nobody said what is live", async () => {
    const { tools } = await withTodos();
    expect((await open(tools)).some((r) => r.inFlight)).toBe(false);
  });
});

/*
 * The three times read_todo reports, in the tool's absent-rather-than-null
 * idiom applied to time: createdAt always, updatedAt only once the text has
 * actually been edited (equality is the store's "never edited", and here it
 * reads as absence), closedAt exactly on closed todos. What a session does
 * with them — judging staleness before trusting an old body — depends on
 * absence meaning absence, so the quiet row must stay quiet.
 */
describe("read_todo's times", () => {
  async function aTodo() {
    const product = await createProduct(`Times ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "A dated thought", BY_HUMAN);
    const tools = await productTools(product.id, "some-session-id");
    return { todo, tools };
  }

  async function read(tools: HarnessTool[], id: string) {
    return JSON.parse(await tool(tools, "read_todo")!.run({ todo_id: id } as never)) as {
      createdAt: string;
      updatedAt?: string;
      closedAt?: string;
    };
  }

  it("carries createdAt and nothing else on an untouched open todo", async () => {
    const { todo, tools } = await aTodo();
    const row = await read(tools, todo.ref);
    expect(row.createdAt).toBe(todo.createdAt);
    expect(row).not.toHaveProperty("updatedAt");
    expect(row).not.toHaveProperty("closedAt");
  });

  it("carries updatedAt once the text has been edited", async () => {
    const { todo, tools } = await aTodo();
    // Step past the strftime's millisecond grain, or the bump lands on the
    // same stamp and honestly reads as never-edited.
    await new Promise((r) => setTimeout(r, 5));
    await updateTodo(BY_PLATFORM, todo.id, { body: "Now with detail." });
    const row = await read(tools, todo.ref);
    expect(row.updatedAt).toBeDefined();
    expect(row.updatedAt! > row.createdAt).toBe(true);
  });

  it("carries closedAt exactly when closed, and drops it on reopen", async () => {
    const { todo, tools } = await aTodo();
    await setTodoState(BY_PLATFORM, todo.id, "closed");
    expect((await read(tools, todo.ref)).closedAt).toBeDefined();
    await setTodoState(BY_PLATFORM, todo.id, "open");
    expect(await read(tools, todo.ref)).not.toHaveProperty("closedAt");
  });
});

/**
 * The fast lane for grilling (AFK-102). Like `set_stage` it acts on the
 * session rather than the store, so it arrives as a hook — and its absence
 * is the fallback signal: a surface with no way to reach a human (tests,
 * the HTTP door) simply does not offer it, and the grilling skill falls
 * back to AskUserQuestion.
 */
describe("ask_questions", () => {
  async function withAsk() {
    const ask = vi.fn(async () => JSON.stringify({ answers: [] }));
    const product = await createProduct(`Ask ${Math.random().toString(36).slice(2)}`);
    const tools = await productTools(product.id, "some-session-id", undefined, { ask });
    return { ask, tools };
  }

  it("is offered exactly where a session can be blocked on a human", async () => {
    expect(tool((await withAsk()).tools, "ask_questions")).toBeDefined();
    expect(tool(await surface(), "ask_questions")).toBeUndefined();
  });

  it("validates the batch, then hands it whole to the session", async () => {
    const { ask, tools } = await withAsk();
    const input = {
      questions: [
        { question: "Q1", options: [{ label: "a", recommended: true }, { label: "b" }] },
      ],
      remaining_estimate: 2,
    };
    await tool(tools, "ask_questions")!.run(input as never);
    expect(ask).toHaveBeenCalledWith(input);
  });

  /* The premise rules live in the tool, not the skill: a batch that puts a
     go/no-go anywhere but last was written against answers nobody predicted,
     and is refused whole rather than half-served. */
  it("refuses a batch that speculates past a go/no-go", async () => {
    const { ask, tools } = await withAsk();
    await expect(async () =>
      tool(tools, "ask_questions")!.run({
        questions: [
          { question: "Go?", options: [{ label: "build" }, { label: "stop" }] },
          { question: "Q2", options: [{ label: "a", recommended: true }, { label: "b" }] },
        ],
      } as never),
    ).rejects.toThrow(/only close a batch/);
    expect(ask).not.toHaveBeenCalled();
  });

  /* Same lesson as set_agenda: nested field metadata does not survive the
     SDK's conversion, so the description is the one place the caps reach
     the agent. */
  it("states every nested cap in the tool description", async () => {
    const description = tool((await withAsk()).tools, "ask_questions")!.description;
    for (const cap of [QUESTION_MAX, HEADER_MAX, OPTION_LABEL_MAX, OPTION_DESCRIPTION_MAX]) {
      expect(description).toContain(String(cap));
    }
    // The header is the one cap whose unit an agent could read as words
    // rather than characters, and it is the one AFK-104 overshot.
    expect(description).toContain(`header at most ${HEADER_MAX} characters`);
  });
});

/**
 * The tool AFK-140 added, and the one thing it does that `edit_doc` does not
 * have to.
 *
 * A todo body is capped, and `update_todo` gets that check free from its
 * schema — the argument it takes *is* the stored value. An edit's argument is
 * a fragment, so the cap has to be checked against a value no schema ever
 * sees. Nothing else in the store has that shape, which is why it is pinned
 * here rather than left to the shared `applyEdit`.
 */
describe("edit_todo", () => {
  async function withBody(body: string) {
    const product = await createProduct(`Edit ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Has a body", BY_HUMAN, body);
    return { todo, tools: await productTools(product.id, "s1", todo.id, { hooks: spyHooks() }) };
  }

  it("replaces the passage and leaves the rest as its author wrote it", async () => {
    const { todo, tools } = await withBody("First line.\nSecond line.\nThird line.");
    await tool(tools, "edit_todo")!.run({
      todo_id: todo.ref,
      old_string: "Second line.",
      new_string: "Second line, corrected.",
    } as never);
    expect((await getTodo(todo.id))!.body).toBe("First line.\nSecond line, corrected.\nThird line.");
  });

  /* An edit is how a section comes out — an old `## Design` body section
     folded into a document, say. */
  it("deletes with an empty new_string", async () => {
    const { todo, tools } = await withBody("Keep this.\n\n## Design\nGone.\n");
    await tool(tools, "edit_todo")!.run({
      todo_id: todo.ref,
      old_string: "\n## Design\nGone.\n",
      new_string: "",
    } as never);
    expect((await getTodo(todo.id))!.body).toBe("Keep this.\n");
  });

  /* The guard, in the words the schema would have used — an agent that has
     just been told to trim 12 characters can retry; one told only the maximum
     guesses. */
  it("refuses an edit that pushes the body through the guard", async () => {
    const { todo, tools } = await withBody(`${"x".repeat(TODO_BODY_MAX - 5)}\nTAIL`);
    await expect(async () =>
      tool(tools, "edit_todo")!.run({
        todo_id: todo.ref,
        old_string: "TAIL",
        new_string: "TAIL".padEnd(20, "!"),
      } as never),
    ).rejects.toThrow(`max ${TODO_BODY_MAX} — trim 16`);
    expect((await getTodo(todo.id))!.body).toContain("\nTAIL");
  });

  /* Same reach as `update_todo`: a todo on another product is amended where
     it was filed, and the result says which list that was (AFK-161). */
  it("amends a todo on another product, and names it", async () => {
    const other = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createTodo(other.id, "Not yours", BY_HUMAN, "Their words.");
    const { tools } = await withBody("Mine.");
    const written = JSON.parse(
      await tool(tools, "edit_todo")!.run({
        todo_id: theirs.id,
        old_string: "Their",
        new_string: "Amended",
      } as never),
    );
    expect(written.product).toBe(other.name);
    expect((await getTodo(theirs.id))!.body).toBe("Amended words.");
  });

  it("refuses an old_string that is not there, rather than writing nothing", async () => {
    const { todo, tools } = await withBody("As written.");
    await expect(async () =>
      tool(tools, "edit_todo")!.run({
        todo_id: todo.ref,
        old_string: "not present",
        new_string: "x",
      } as never),
    ).rejects.toThrow(/old_string not found/);
    expect((await getTodo(todo.id))!.body).toBe("As written.");
  });
});

/**
 * Closing the todo a session was started on is how that session says it is
 * done. Now that `close_todo` reaches every list (AFK-161), the one thing that
 * has to stay exact is which close means it: that todo, closed — not a
 * neighbour, not another product's, and not a reopen.
 */
describe("close_todo", () => {
  async function startedOn() {
    const product = await createProduct(`Close ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Started on", BY_HUMAN);
    const neighbour = await createTodo(product.id, "Beside it", BY_HUMAN);
    const elsewhere = await createProduct(`Far ${Math.random().toString(36).slice(2)}`);
    const foreign = await createTodo(elsewhere.id, "On another list", BY_HUMAN);
    const hooks = spyHooks();
    return { todo, neighbour, foreign, hooks, tools: await productTools(product.id, "s1", todo.id, { hooks }) };
  }

  it("ends the session that closes the todo it was started on", async () => {
    const { todo, hooks, tools } = await startedOn();
    await tool(tools, "close_todo")!.run({ todo_id: todo.ref } as never);
    expect(hooks.finish).toHaveBeenCalledTimes(1);
  });

  it("ends nothing when it closes a neighbour or another product's todo", async () => {
    const { neighbour, foreign, hooks, tools } = await startedOn();
    await tool(tools, "close_todo")!.run({ todo_id: neighbour.ref } as never);
    await tool(tools, "close_todo")!.run({ todo_id: foreign.ref, outcome: "wont_do" } as never);
    expect((await getTodo(foreign.id))!.outcome).toBe("wont_do");
    expect(hooks.finish).not.toHaveBeenCalled();
  });

  it("ends nothing on a reopen, even of its own todo", async () => {
    const { todo, hooks, tools } = await startedOn();
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await tool(tools, "close_todo")!.run({ todo_id: todo.ref, reopen: true } as never);
    expect((await getTodo(todo.id))!.state).toBe("open");
    expect(hooks.finish).not.toHaveBeenCalled();
  });

  /* AFK-5676. A session's reopen leaves no stop: no person pressed it, so
     nothing would ever lift it, and the todo starts at its place in the order. */
  it("reopens a todo unstopped, in its filing place", async () => {
    const { neighbour, tools } = await startedOn();
    await setTodoState(BY_PLATFORM, neighbour.id, "closed", "done");
    await tool(tools, "close_todo")!.run({ todo_id: neighbour.ref, reopen: true } as never);
    expect(await getTodo(neighbour.id)).toMatchObject({ state: "open", outcome: null, stoppedAt: null, stoppedBy: null });
  });

  /* AFK-453. A Do reopening its own todo goes on working it, so the card
     stays on the board — in Building, under its live session (AFK-573) —
     rather than dropping to the backlog under it, as one client Do's did. */
  it("keeps a Do's own todo on Activity when it reopens it, in Building under its session", async () => {
    const product = await createProduct(`Reopen ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Done, then redone", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    expect(columnFor((await getTodo(todo.id))!, { status: "running", asks: 0 })).toBe("done");

    const tools = await productTools(product.id, row.id, todo.id, { hooks: spyHooks() });
    await tool(tools, "close_todo")!.run({ todo_id: todo.ref, reopen: true } as never);
    const reopened = (await getTodo(todo.id))!;
    expect(reopened.state).toBe("open");
    expect(reopened.onActivityAt).not.toBeNull();
    expect(columnFor(reopened, { status: "running", asks: 0 })).toBe("building");
  });

  it("leaves a reopen off Activity in its filing place from a Chat, or for a todo not its own", async () => {
    const product = await createProduct(`Reopen ${Math.random().toString(36).slice(2)}`);
    const own = await createTodo(product.id, "A Chat's own", BY_HUMAN);
    const neighbour = await createTodo(product.id, "Beside a Do's", BY_HUMAN);
    const doTodo = await createTodo(product.id, "A Do's own", BY_HUMAN);
    for (const t of [own, neighbour]) {
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
    }

    const chat = await productTools(product.id, "s-chat", own.id, { hooks: { answerQuestions: vi.fn() } });
    await tool(chat, "close_todo")!.run({ todo_id: own.ref, reopen: true } as never);
    expect(await getTodo(own.id)).toMatchObject({ state: "open", onActivityAt: null });

    const doTools = await productTools(product.id, "s-do", doTodo.id, { hooks: spyHooks() });
    await tool(doTools, "close_todo")!.run({ todo_id: neighbour.ref, reopen: true } as never);
    expect(await getTodo(neighbour.id)).toMatchObject({ state: "open", onActivityAt: null });
    // A reopen keeps the todo's filing place (AFK-2910).
    const mine = new Set([own.id, neighbour.id, doTodo.id]);
    expect((await listOpenWork()).filter((t) => mine.has(t.id)).map((t) => t.id)).toEqual([own.id, neighbour.id, doTodo.id]);
  });
});

/**
 * AFK-147. The tool is the session's way to retire a repo, so what it answers
 * is what a session learns: whether it took.
 */
describe("archive_repo", () => {
  async function productWithTwoRepos() {
    const product = await createProduct(`Repos ${Math.random().toString(36).slice(2)}`);
    await createProductRepo(product.id, "api");
    await createProductRepo(product.id, "retired");
    const tools = await productTools(product.id, "some-session-id");
    return { product, tools };
  }

  it("archives a repo and takes it out of use", async () => {
    const { product, tools } = await productWithTwoRepos();
    const result = await tool(tools, "archive_repo")!.run({ repo: "retired" } as never);
    expect(JSON.parse(result)).toEqual({ name: "retired", archived: true });
    const p = (await getProduct(product.id))!;
    expect(p.repos.map((r) => r.name)).toEqual(["api"]);
    expect(p.archivedRepos.map((r) => r.name)).toEqual(["retired"]);
  });

  it("restores with the same call", async () => {
    const { product, tools } = await productWithTwoRepos();
    await tool(tools, "archive_repo")!.run({ repo: "retired" } as never);
    const result = await tool(tools, "archive_repo")!.run({
      repo: "retired",
      restore: true,
    } as never);
    expect(JSON.parse(result)).toEqual({ name: "retired", archived: false });
    expect((await getProduct(product.id))!.repos.map((r) => r.name)).toEqual(["api", "retired"]);
  });
});

/**
 * `request_command` (AFK-276). What is pinned here is the gating — the same
 * rule `ask_questions` follows, and for the same reason — and the two checks
 * that happen before a card ever reaches a human: a repo that does not exist,
 * and a command that could run itself.
 */
describe("request_command", () => {
  async function withCard(repos: string[] = []) {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    for (const name of repos) await createProductRepo(product.id, name);
    const ask = vi.fn(async () => "asked");
    const place = vi.fn(async (_call: unknown) => '{"ran":true}');
    return {
      product,
      place,
      tools: await productTools(product.id, "some-session-id", undefined, { ask, command: place }),
    };
  }

  /* No callback, no surface to answer it on. An outside session on the HTTP
     MCP route would otherwise get a tool that parks on a card nobody can see. */
  it("is not served without a way to reach a human", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    expect(tool(await productTools(product.id, "some-session-id"), "request_command")).toBeUndefined();
    expect(tool((await withCard()).tools, "request_command")).toBeDefined();
  });

  it("refuses a command that could run itself, rather than stripping it", async () => {
    const { tools } = await withCard();
    await expect(async () =>
      tool(tools, "request_command")!.run({
        title: "Two things",
        why: "Only you can.",
        command: "cd /tmp\nrm -rf x",
      } as never),
    ).rejects.toThrow(/a newline at position 7/);
  });

  /* Found now, on the call, rather than when the human presses the button and
     the POST comes back 400 at them. */
  it("refuses a repo this product does not have, and names the ones it does", async () => {
    const { tools } = await withCard(["acme-platform"]);
    await expect(async () =>
      tool(tools, "request_command")!.run({
        title: "Set a secret",
        why: "Only you hold it.",
        command: "whoami",
        repo: "platform-web",
      } as never),
    ).rejects.toThrow(/has no repo "platform-web"[\s\S]*acme-platform/);
  });

  it("takes no repo at all, because most commands belong to none", async () => {
    const { tools, place } = await withCard(["acme-platform"]);
    await tool(tools, "request_command")!.run({
      title: "Set a secret",
      why: "Only you hold it.",
      command: "whoami",
    } as never);
    expect(place.mock.calls[0][0]).not.toHaveProperty("repo");
  });

  /* The browser holds a session id and nothing else, so the product the shell
     opens in has to be put on the call here. */
  it("puts the product on the call, and the ref where there is a todo", async () => {
    const { product, place } = await withCard();
    const todo = await createTodo(product.id, "A todo", BY_HUMAN);
    const onTodo = await productTools(product.id, "some-session-id", todo.id, { ask: vi.fn(async () => "asked"), command: place });
    await tool(onTodo, "request_command")!.run({
      title: "Set a secret",
      why: "Only you hold it.",
      command: "whoami",
    } as never);
    expect(place).toHaveBeenCalledWith(
      expect.objectContaining({ productId: product.id, ref: todo.ref }),
    );
  });

  it("names no ref on a session with no todo", async () => {
    const { tools, place } = await withCard();
    await tool(tools, "request_command")!.run({
      title: "Set a secret",
      why: "Only you hold it.",
      command: "whoami",
    } as never);
    expect(place).toHaveBeenCalledWith(expect.objectContaining({ ref: null }));
  });
});

/*
 * AFK-440: the ops manager's scheduled wakes' read tools, its register and
 * its rehearsal record — on an ops-manager session with the role on, and on
 * nothing else, as `read_alerts` is.
 */
describe("the ops manager's wake tools (AFK-440)", () => {
  const OPS_TOOLS = ["read_release_train", "read_expiries", "set_expiry", "remove_expiry", "record_rehearsal", "read_proposals", "prepare_release"];

  async function opsProduct(clientId?: string) {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`, clientId ? { clientId } : undefined);
    await setProductRole(product.id, "ops_manager", true);
    const policy = await createDoc(
      { productId: product.id, roleJob: "ops_manager" },
      "Ops policy",
      "```ops-schedule\nsoak: 24h\nwindow: daily 00:00-00:00 UTC\nexpiry_lead: 30d\nrehearsal: 7d\n```\n",
    );
    await setDocAccepted(policy.id, true);
    const ops = await createSession("product", product.id, "Release train", "ops_manager");
    return { product, tools: await productTools(product.id, ops.id) };
  }

  it("reach the ops manager, and no other session on the product", async () => {
    const { product, tools } = await opsProduct();
    for (const name of OPS_TOOLS) expect(tool(tools, name)).toBeDefined();
    const explorer = await createSession("product", product.id, "Just looking");
    for (const name of OPS_TOOLS) expect(tool(await productTools(product.id, explorer.id), name)).toBeUndefined();
  });

  it("reads what work waits on to be delivered, and prepares a release only on a hub (AFK-1925)", async () => {
    const { tools } = await opsProduct();
    expect(JSON.parse(await tool(tools, "read_proposals")!.run({} as never))).toEqual({ proposals: [], evaluated: [], release: null, promotions: { due: [], stalled: [], held: [] }, targetHolds: [] });
    await expect(Promise.resolve().then(() => tool(tools, "prepare_release")!.run({ build_id: "b1" } as never))).rejects.toThrow(/only a hub prepares a release/);
  });

  it("files an expiry against this product, and reads it back with its lead time and wake date", async () => {
    const { product, tools } = await opsProduct();
    await tool(tools, "set_expiry")!.run({
      service: "apple",
      what_lapses: "distribution certificate (ACME-111)",
      expires_at: "2027-09-16",
      lead_days: 60,
    } as never);
    const read = JSON.parse(await tool(tools, "read_expiries")!.run({} as never));
    expect(read).toMatchObject({ policy: "accepted", expiryLeadDays: 30 });
    expect(read.entries).toMatchObject([
      {
        service: "apple",
        whatLapses: "distribution certificate (ACME-111)",
        productId: product.id,
        expiresAt: "2027-09-16T00:00:00.000Z",
        dateOwed: false,
        leadDaysInForce: 60,
        wakeFrom: "2027-07-18T00:00:00.000Z",
        pairedWith: [],
      },
    ]);
  });

  it("files an entry whose date is owed, which reads as date owed and is never due (AFK-1139)", async () => {
    const { tools } = await opsProduct();
    await tool(tools, "set_expiry")!.run({ service: "ovh", what_lapses: "cell API key" } as never);
    const read = JSON.parse(await tool(tools, "read_expiries")!.run({} as never));
    expect(read.entries).toMatchObject([{ whatLapses: "cell API key", expiresAt: null, dateOwed: true, wakeFrom: null, due: false }]);
  });

  it("marks an entry another of the client's products files for the same day, and nobody else's (AFK-1139)", async () => {
    const client = await createClient(`Pair ${Math.random().toString(36).slice(2)}`);
    const { tools } = await opsProduct(client.id);
    const sibling = await createProduct(`Sibling ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    const stranger = await createProduct(`Stranger ${Math.random().toString(36).slice(2)}`);
    const theirs = await upsertExpiry({ service: "apple", whatLapses: "cert", productId: sibling.id, expiresAt: "2027-03-01T09:00:00.000Z" });
    await upsertExpiry({ service: "apple", whatLapses: "cert", productId: stranger.id, expiresAt: "2027-03-01T09:00:00.000Z" });
    await upsertExpiry({ service: "apple", whatLapses: "other", productId: sibling.id, expiresAt: "2027-03-02T09:00:00.000Z" });
    await tool(tools, "set_expiry")!.run({ service: "apple", what_lapses: "cert", expires_at: "2027-03-01T18:00:00Z" } as never);
    const read = JSON.parse(await tool(tools, "read_expiries")!.run({} as never));
    expect(read.entries[0].pairedWith).toEqual([{ id: theirs.id, productId: sibling.id, productName: sibling.name }]);
  });

  it("removes an entry by its id, saying why, so it leaves the register and never wakes again (AFK-1087)", async () => {
    const { tools } = await opsProduct();
    const set = async (what: string) =>
      JSON.parse(
        await tool(tools, "set_expiry")!.run({ service: "apple", what_lapses: what, expires_at: "2020-01-01" } as never),
      ) as { id: number };
    const revoked = await set("certificate (OLD-1)");
    const live = await set("certificate (NEW-2)");
    const before = JSON.parse(await tool(tools, "read_expiries")!.run({} as never));
    expect(before.entries.map((e: { id: number; due: boolean }) => [e.id, e.due])).toEqual([
      [live.id, true],
      [revoked.id, true],
    ]);

    const result = JSON.parse(
      await tool(tools, "remove_expiry")!.run({ id: revoked.id, why: "revoked by the renewal" } as never),
    );
    expect(result).toMatchObject({
      removed: { id: revoked.id, whatLapses: "certificate (OLD-1)", expiresAt: "2020-01-01T00:00:00.000Z" },
      why: "revoked by the renewal",
    });
    const after = JSON.parse(await tool(tools, "read_expiries")!.run({} as never));
    expect(after.entries.map((e: { id: number }) => e.id)).toEqual([live.id]);
    await expect(async () => tool(tools, "remove_expiry")!.run({ id: revoked.id, why: "again" } as never)).rejects.toThrow(
      /no entry/,
    );

    const other = await createProduct(`Other ${Math.random().toString(36).slice(2)}`);
    const theirs = await upsertExpiry({ service: "apple", whatLapses: "theirs", productId: other.id });
    await expect(async () => tool(tools, "remove_expiry")!.run({ id: theirs.id, why: "not mine" } as never)).rejects.toThrow(
      /no entry/,
    );
  });

  it("records a rehearsal, and the cadence counts from the last that passed", async () => {
    const { tools } = await opsProduct();
    const failed = JSON.parse(
      await tool(tools, "record_rehearsal")!.run({ outcome: "failed", note: "no backup reachable" } as never),
    );
    expect(Date.parse(failed.nextOwedAt)).toBeLessThanOrEqual(Date.now());
    const passed = JSON.parse(
      await tool(tools, "record_rehearsal")!.run({ outcome: "passed", note: "restored into scratch" } as never),
    );
    expect(Date.parse(passed.nextOwedAt) - Date.parse(passed.rehearsal.recordedAt)).toBe(7 * 86_400_000);
  });

  it("reads the release train, naming what holds it", async () => {
    const { tools } = await opsProduct();
    const train = JSON.parse(await tool(tools, "read_release_train")!.run({} as never));
    expect(train).toMatchObject({ policy: "accepted", candidate: null, due: false, windowOpen: true, recentWakes: [] });
    expect(train.why).toMatch(/names no stg_health/);
  });
});

/* AFK-1010: auto-mode entries are retired, and so are the tools that read and wrote them. */
describe("the retired auto-mode tools", () => {
  it("are served to no session, the ops manager's on an accepted policy included", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "stg is disposable");
    await setDocAccepted(policy.id, true);
    const opsSession = await createSession("product", product.id, "Policy wake", "ops_manager");
    const tools = await productTools(product.id, opsSession.id, undefined, { ask: vi.fn() });
    expect(tool(tools, "set_auto_mode")).toBeUndefined();
    expect(tool(tools, "read_auto_mode")).toBeUndefined();
  });
});

/*
 * AFK-376: `add_slide`, `present` and `record_demo_outcome` are the product
 * manager's own reach into the deck a kick-off's preparation inserts before it
 * wakes — gated the same way `read_alerts`/`place_epic` are above.
 */
describe("add_slide", () => {
  it("is offered to a product_manager session on a role-on product with a deck open, and appends to it", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const tools = await productTools(product.id, pm.id);

    const addTool = tool(tools, "add_slide");
    expect(addTool).toBeDefined();
    const slide = JSON.parse(
      await addTool!.run({ kind: "note", title: "Table service", line: "Two tills now share one tab." } as never),
    );
    expect(slide.kind).toBe("note");
    expect(await getSlide(slide.id)).toMatchObject({ title: "Table service" });
  });

  /* AFK-471: a hand slide asked the user to approve an ask only they could
     act on; the ask is an item on the information note now, and the tool,
     not only the briefing, refuses the kind. */
  it("takes no hand slide, though past decks keep the kind", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const kind = tool(await productTools(product.id, pm.id), "add_slide")!.schema.kind as z.ZodType;
    expect(kind.safeParse("hand").success).toBe(false);
    expect(kind.safeParse("note").success).toBe(true);
  });

  it("refuses where no kick-off is open yet", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const tools = await productTools(product.id, pm.id);
    await expect(async () =>
      tool(tools, "add_slide")!.run({ kind: "note", title: "x", line: "y" } as never),
    ).rejects.toThrow(/no kick-off is open on this product/);
  });

  it("is withheld from a product_manager session when the role is off, and from a non-product_manager session", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    expect(tool(await productTools(product.id, pm.id), "add_slide")).toBeUndefined();

    await setProductRole(product.id, "product_manager", true);
    const explorer = await createSession("product", product.id, "Just looking");
    expect(tool(await productTools(product.id, explorer.id), "add_slide")).toBeUndefined();
  });
});

/*
 * AFK-521: the stage's own arrows replaced `present`, and the product
 * manager, answering behind a user who is usually slides ahead, marks the
 * slide it asked about so the stage can show the bar and the chip dot.
 */
describe("ask_about_slide", () => {
  it("marks a slide asked about, and clears it once settled", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const tools = await productTools(product.id, pm.id);
    expect(tool(tools, "present")).toBeUndefined();
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "note", title: "A printer dies", line: "The order survives." } as never),
    );

    const asked = JSON.parse(await tool(tools, "ask_about_slide")!.run({ slide: slide.id } as never));
    expect(asked.askedAt).not.toBeNull();
    expect((await getSlide(slide.id))!.askedAt).toBe(asked.askedAt);

    const settled = JSON.parse(await tool(tools, "ask_about_slide")!.run({ slide: slide.id, settled: true } as never));
    expect(settled.askedAt).toBeNull();
    expect((await getSlide(slide.id))!.askedAt).toBeNull();
  });

  it("refuses a slide not on this deck", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const tools = await productTools(product.id, pm.id);
    await expect(async () => tool(tools, "ask_about_slide")!.run({ slide: "no-such-slide" } as never)).rejects.toThrow(/no slide/);
  });
});

describe("read_deck", () => {
  it("reads the deck back — slides with their ids and steps, and where the user is (AFK-412, AFK-521)", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const deck = await createDeck(product.id);
    const tools = await productTools(product.id, pm.id);
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({
        kind: "note",
        title: "A note reaches the kitchen",
        line: "Shown arriving on the display.",
        points: ["Till: add a note", "Display: the note arrives"],
      } as never),
    );
    await placeInSitting(deck.id, slide.id);

    // A second session on the same product — the one at the sitting is often not the assembler.
    const sitting = await createSession("product", product.id, "Sitting", "product_manager");
    const read = JSON.parse(await tool(await productTools(product.id, sitting.id), "read_deck")!.run({} as never));
    expect(read.id).toBe(deck.id);
    expect(read.currentSlideId).toBe(slide.id);
    expect(read.endReachedAt).toBeNull();
    expect(read.slides).toHaveLength(1);
    expect(read.slides[0]).toMatchObject({
      id: slide.id,
      kind: "note",
      points: ["Till: add a note", "Display: the note arrives"],
      hasStill: false,
      outcome: null,
      asked: false,
      carried: false,
    });
    expect(read.answeredByEye).toBeUndefined();
    // A deck neither starts nor waits for a pass (AFK-1906).
    expect(read).not.toHaveProperty("passes");
  });

  it("says nothing of a pass in read_deck's or finish_assembly's description (AFK-1906)", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const tools = await productTools(product.id, pm.id);
    for (const name of ["read_deck", "finish_assembly"]) {
      expect(tool(tools, name)!.description).not.toMatch(/\bpass(es)?\b/);
    }
  });

  /* AFK-1953: a by-eye check is the UX manager's Inbox item, so add_slide
     refuses the kind in words, and still takes it in its input for a release. */
  it("refuses a by-eye slide, saying where such a check goes now (AFK-1953)", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const deck = await createDeck(product.id);
    const add = tool(await productTools(product.id, pm.id), "add_slide")!;
    await expect(add.run({ kind: "by_eye", title: "Dark room", line: "Read it in the dark", points: [] } as never)).rejects.toThrow(/a deck takes no by-eye slide any more/);
    expect(await listSlidesForDeck(deck.id)).toEqual([]);
  });

  /* AFK-496: an epic the product manager made itself is a decision taken
     without the user, read back here for the information slide. */
  it("hands back the epics the product manager made, with their members, and no one else's", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const explorer = await createSession("product", product.id, "Explore");
    await createDeck(product.id);
    const slices = [await createTodo(product.id, "Slice 1", BY_HUMAN), await createTodo(product.id, "Slice 2", BY_HUMAN)];
    const pmTools = await productTools(product.id, pm.id);
    const made = JSON.parse(await tool(pmTools, "create_epic")!.run({ title: "Guest ordering" } as never));
    for (const s of slices) await tool(pmTools, "update_todo")!.run({ todo_id: s.ref, epic: made.ref } as never);
    await createEpic({ productId: product.id, title: "Drawn", creatorSessionId: explorer.id });

    // A later wake of the role reads it back: "you" is the role, not the session.
    const later = await createSession("product", product.id, "Sitting", "product_manager");
    const read = JSON.parse(await tool(await productTools(product.id, later.id), "read_deck")!.run({} as never));
    expect(read.epicsMade).toHaveLength(1);
    expect(read.epicsMade[0]).toMatchObject({ ref: made.ref, title: "Guest ordering" });
    expect(read.epicsMade[0].members).toEqual(
      expect.arrayContaining(slices.map((s) => ({ ref: s.ref, title: s.title }))),
    );
    expect(read.epicsMade[0].members).toHaveLength(2);
  });
});

/* AFK-525: the ops manager files asks and trust todos as holds the work
   needs. Since AFK-687 both reach the Inbox, and read_deck lists neither. */
describe("asks and trust todos", () => {
  async function sitting(opts: { productManager?: boolean } = {}) {
    // A client of its own: an invite is asked once per client (AFK-568).
    const suffix = Math.random().toString(36).slice(2);
    const product = await createProduct(`Probe ${suffix}`, { clientId: (await createClient(`Probe ${suffix}`)).id });
    await setProductRole(product.id, "ops_manager", true);
    if (opts.productManager ?? true) await setProductRole(product.id, "product_manager", true);
    const ops = await createSession("product", product.id, "Readiness", "ops_manager");
    const work = await createTodo(product.id, "Tap to Pay", BY_HUMAN);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
    await setDocAccepted(policy.id, true);
    return { product, ops, work, policy, tools: await productTools(product.id, ops.id) };
  }

  it("files an ask the work needs, and read_deck leaves it to the Inbox (AFK-687)", async () => {
    const { product, work, tools } = await sitting();
    const stripe = {
      title: "Stripe test key",
      steps: [{ text: "in Stripe's test mode, create a restricted key and save it to Key Vault platform-secrets-prod as shop-stripe" }],
      wall: "not_invited",
      platform: "Stripe",
      why: "Stripe issues a restricted key only to an account administrator",
      tried: "no Stripe key in the vaults, and no token held can mint one; https://docs.stripe.com/api/restricted_keys makes one only with a secret key",
      for: [work.ref],
    };
    // afk reads no Key Vault (AFK-4533): the check is refused, and the ask takes a line the ops manager reads.
    await expect(
      Promise.resolve().then(() => tool(tools, "file_ask")!.run({ ...stripe, key_vault: { vault: "platform-secrets-prod", secret: "shop-stripe" } } as never)),
    ).rejects.toThrow(KEY_VAULT_REFUSAL);
    expect((await needsOf(work.id)).needs).toEqual([]);
    const filed = JSON.parse(await tool(tools, "file_ask")!.run({ ...stripe, at_assembly: "shop-stripe is in platform-secrets-prod" } as never));
    expect(filed).toMatchObject({ hold: "ask", holds: [work.ref] });
    expect((await needsOf(work.id)).needs.map((t) => t.ref)).toEqual([filed.ref]);

    const trust = JSON.parse(
      await tool(tools, "file_trust")!.run({
        title: "Read stg's event log",
        body: "Let sessions run a read-only query against stg's event log.",
        for: [work.ref],
        old_string: "logs and get.",
        new_string: "logs, get, and a read-only query of the event log.",
      } as never),
    );
    expect(trust).toMatchObject({ hold: "trust", holds: [work.ref] });
    expect(trust).not.toHaveProperty("onDeck");
    const asks = JSON.parse(await tool(tools, "read_asks")!.run({} as never));
    expect(asks.holds.map((h: { ref: string }) => h.ref)).toEqual(expect.arrayContaining([filed.ref, trust.ref]));

    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const read = JSON.parse(await tool(await productTools(product.id, pm.id), "read_deck")!.run({} as never));
    expect(read).not.toHaveProperty("openAsks");
    expect(read).not.toHaveProperty("siblingAsks");
    // The amendment never reaches the deck.
    expect(read.slides.filter((sl: { kind: string }) => sl.kind === "amendment")).toEqual([]);
  });

  /* AFK-526: a trust todo carries its amendment as an exact edit, checked
     against the policy, and draft_amendment redrafts it. */
  it("files a trust todo only with an amendment that applies, and redrafts it", async () => {
    const { product, work, tools } = await sitting();
    await expect(async () =>
      tool(tools, "file_trust")!.run({
        title: "x",
        body: "y",
        for: [work.ref],
        old_string: "not in the policy",
        new_string: "z",
      } as never),
    ).rejects.toThrow(/does not apply to the Ops policy/);
    expect(await listOpenHolds(product.id)).toEqual([]);

    await createDeck(product.id);
    const trust = JSON.parse(
      await tool(tools, "file_trust")!.run({
        title: "Read the event log",
        body: "Lets sessions read stg's event log.",
        for: [work.ref],
        old_string: "logs and get.",
        new_string: "logs, get and the event log.",
      } as never),
    );
    const redraft = JSON.parse(
      await tool(tools, "draft_amendment")!.run({
        trust: trust.ref,
        old_string: "logs and get.",
        new_string: "logs, get and the audit table.",
      } as never),
    );
    expect(redraft).toMatchObject({ trust: trust.ref });
    const asks = JSON.parse(await tool(tools, "read_asks")!.run({} as never));
    expect(asks.holds[0].amendment).toMatchObject({ newString: "logs, get and the audit table." });
    // An open deck takes no amendment slide (AFK-687).
    expect(await listSlidesForDeck((await currentDeckForProduct(product.id))!.id)).toEqual([]);
    await expect(async () => tool(tools, "draft_amendment")!.run({ trust: work.ref, old_string: "a", new_string: "b" } as never)).rejects.toThrow(
      /not a trust todo/,
    );
  });

  /* AFK-1010: auto-mode entries are retired, so an amendment carries no
     entry writes, and its trust todo closes once the user accepts it. */
  it("closes a trust todo on the Accept alone, with no entry writes owed (AFK-1010)", async () => {
    const { work, tools } = await sitting();
    const base = { title: "Read the event log", body: "Lets sessions read stg's event log.", for: [work.ref], old_string: "logs and get.", new_string: "logs, get and the event log." };
    const trust = JSON.parse(await tool(tools, "file_trust")!.run(base as never));
    const asks = JSON.parse(await tool(tools, "read_asks")!.run({} as never));
    expect(asks.holds[0].amendment).toEqual({ oldString: "logs and get.", newString: "logs, get and the event log.", replaceAll: false });
    expect(asks.holds[0]).not.toHaveProperty("writesOwed");

    const { settlePendingAmendment } = await import("./amendments");
    const { pendingAmendmentFor } = await import("@/lib/store/bound/amendments");
    const pending = (await pendingAmendmentFor((await getTodo(trust.ref))!.id))!;
    expect((await settlePendingAmendment(pending.id, "accepted", null))!.outcome).toBe("accepted");
    expect(JSON.parse(await tool(tools, "close_todo")!.run({ todo_id: trust.ref, outcome: "done" } as never))).toMatchObject({ state: "closed", outcome: "done" });
  });

  it("files an ask and a trust todo on a product with no sitting (AFK-687), and refuses work on another product", async () => {
    const { work, tools } = await sitting({ productManager: false });
    const filed = JSON.parse(await tool(tools, "file_ask")!.run({ ...WALL, title: "x", steps: [{ text: "y" }], for: [work.ref] } as never));
    expect(filed).toMatchObject({ hold: "ask", wall: "Physical · Venue" });
    const trust = JSON.parse(
      await tool(tools, "file_trust")!.run({ title: "x", body: "y", for: [work.ref], old_string: "logs and get.", new_string: "logs." } as never),
    );
    expect(trust).toMatchObject({ hold: "trust", amendment: { newString: "logs." } });
    const redraft = JSON.parse(
      await tool(tools, "draft_amendment")!.run({ trust: trust.ref, old_string: "logs and get.", new_string: "get." } as never),
    );
    expect(redraft).toMatchObject({ trust: trust.ref });
    const other = await sitting();
    await expect(async () =>
      tool(other.tools, "file_ask")!.run({ ...WALL, title: "x", steps: [{ text: "y" }], for: [work.ref] } as never),
    ).rejects.toThrow(/on this product/);
  });

  /* AFK-464: the gate is in the tool, not the briefing. */
  it("refuses an ask without its wall, platform, why or tried", async () => {
    const { work, tools } = await sitting();
    const ask = (over: Record<string, unknown>) =>
      tool(tools, "file_ask")!.run({ ...WALL, title: "x", steps: [{ text: "y" }], for: [work.ref], ...over } as never);
    await expect(async () => ask({ wall: undefined })).rejects.toThrow(/file_ask needs the wall/);
    await expect(async () => ask({ wall: "no_api" })).rejects.toThrow(/file_ask needs the wall/);
    await expect(async () => ask({ platform: " " })).rejects.toThrow(/file_ask needs platform/);
    await expect(async () => ask({ why: undefined })).rejects.toThrow(/file_ask needs why/);
    await expect(async () => ask({ tried: "" })).rejects.toThrow(/file_ask needs tried/);
    expect(await listOpenHolds(work.productId)).toEqual([]);
  });

  /* AFK-7278: No machine access stands per act, against the API page read for it. */
  it("refuses a No machine access ask, or a rewrite of one, whose tried links no page", async () => {
    const { work, tools } = await sitting();
    const unlinked = { ...NO_MACHINE, platform: `Unlinked ${Math.random().toString(36).slice(2)}`, tried: "no key held, and its API can't do this" };
    await expect(async () =>
      tool(tools, "file_ask")!.run({ ...unlinked, title: "x", steps: [{ text: "y" }], for: [work.ref] } as never),
    ).rejects.toThrow(/file_ask with wall not_invited needs tried to link, as an http\(s\) URL, the platform's API reference page you read for this act/);
    expect(await listOpenHolds(work.productId)).toEqual([]);
    const filed = JSON.parse(await tool(tools, "file_ask")!.run({ ...unlinked, tried: NO_MACHINE.tried, title: "x", steps: [{ text: "y" }], for: [work.ref] } as never));
    await expect(async () => tool(tools, "show_ask_working")!.run({ ask: filed.ref, ...unlinked } as never)).rejects.toThrow(
      /show_ask_working with wall not_invited needs tried to link/,
    );
    expect((await getTodo(filed.ref))!.askWorking?.tried).toBe(NO_MACHINE.tried);
  });

  /* AFK-7278: a second No machine access ask on one platform sees the first,
     across the client's products, matched on the platform's own name. */
  it("hands back the platform's No machine access asks of the last 30 days, once, across the client's products", async () => {
    const client = await createClient(`Platforms ${Math.random().toString(36).slice(2)}`);
    const make = async (name: string) => {
      const product = await createProduct(`${name} ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
      await setProductRole(product.id, "ops_manager", true);
      const ops = await createSession("product", product.id, "Readiness", "ops_manager");
      const work = await createTodo(product.id, "Deploy", BY_HUMAN);
      return { product, work, tools: await productTools(product.id, ops.id) };
    };
    const shop = await make("Shop");
    const acme = await make("Acme");
    const azure = { ...NO_MACHINE, why: "only a tenant administrator registers an app", tried: "no token held; https://learn.microsoft.com/en-us/graph/api/application-post-applications needs Application.ReadWrite.All" };
    // Each call holds work of its own, so only the platform hands one back.
    const file = async (over: Record<string, unknown>) =>
      JSON.parse(await tool(shop.tools, "file_ask")!.run({ ...azure, steps: [{ text: "y" }], for: [(await createTodo(shop.product.id, "Deploy", BY_HUMAN)).ref], ...over } as never));
    const first = await file({ platform: "Azure", title: "Register an app" });
    expect(first.samePlatform).toBeUndefined();
    // Another wall on the platform is not listed, and nor is another platform.
    expect(await file({ ...WALL, platform: "Azure", title: "Carry the till" })).toMatchObject({ hold: "ask" });
    expect(await file({ platform: "Stripe", title: "Elsewhere" })).toMatchObject({ hold: "ask" });
    // Older than 30 days: not listed.
    const aged = (await listOpenHolds(shop.product.id)).find((t) => t.title === "Elsewhere")!;
    await connection.db.prepare("UPDATE todos SET ask_platform = 'Azure', created_at = created_at - interval '31 days' WHERE id = ?").run(aged.id);

    const handed = JSON.parse(
      await tool(acme.tools, "file_ask")!.run({ ...azure, platform: "Microsoft Azure", title: "Grant a role", steps: [{ text: "y" }], for: [acme.work.ref] } as never),
    );
    expect(handed.notFiledYet).toBe("Grant a role");
    expect(handed.samePlatform.map((a: { ref: string }) => a.ref)).toEqual([first.ref]);
    expect(handed.samePlatform[0]).toMatchObject({ title: "Register an app", product: shop.product.name, platform: "Azure", state: "open", tried: azure.tried });
    expect(handed.note).toMatch(/ask instead for one administrator key for the platform/);
    expect(await listOpenHolds(acme.product.id)).toEqual([]);
    const filed = JSON.parse(
      await tool(acme.tools, "file_ask")!.run({ ...azure, platform: "Microsoft Azure", title: "Grant a role", steps: [{ text: "y" }], for: [acme.work.ref] } as never),
    );
    expect(filed).toMatchObject({ hold: "ask", samePlatform: [expect.objectContaining({ ref: first.ref })] });
    expect(filed.owed).toBeUndefined();

    // AFK-7579: the administrator key's ask, for the ops manager's job alone, is filed with the turn's three calls.
    const keyAsk = {
      ...azure,
      platform: "Azure",
      title: "Make one Azure administrator key",
      steps: [{ text: "Paste the key here.", paste: { name: "AZURE_ADMIN_KEY", scope: "product", jobs: ["ops_manager"] } }],
      credential: { scope: "product", name: "AZURE_ADMIN_KEY" },
      for: [acme.work.ref],
    };
    expect(JSON.parse(await tool(acme.tools, "file_ask")!.run(keyAsk as never)).notFiledYet).toBe(keyAsk.title);
    const key = JSON.parse(await tool(acme.tools, "file_ask")!.run(keyAsk as never));
    expect(key).toMatchObject({ hold: "ask", ...ADMIN_KEY_NOTE });
    expect(key.owed.map((o: string) => o.split(":")[0])).toEqual(["set_expiry", "file_trust", "ask_questions, kind security"]);
  });

  /* AFK-2102: a paste slot's todos are checked when the ask is filed, so a paste never fails narrowing to one that isn't there. */
  it("refuses a paste slot naming a todo that is not on this product", async () => {
    const { work, tools } = await sitting();
    const other = await sitting();
    const ask = (todos: string[]) =>
      tool(tools, "file_ask")!.run({
        ...WALL,
        title: "x",
        steps: [{ text: "Paste it here.", paste: { name: "MAC_KEY", scope: "product", jobs: ["do"], todos } }],
        credential: { scope: "product", name: "MAC_KEY" },
        for: [work.ref],
      } as never);
    await expect(async () => ask(["AFK-999999"])).rejects.toThrow(/AFK-999999, which is no todo on this product/);
    await expect(async () => ask([other.work.ref])).rejects.toThrow(/which is no todo on this product/);
    expect(await listOpenHolds(work.productId)).toEqual([]);
    expect(JSON.parse(await ask([work.ref]))).toMatchObject({ hold: "ask" });
  });

  /* AFK-682: with no agent identity there is no invite to ask once, so a
     second ask on one platform is its own act. AFK-7278: but the first call
     hands back the platform's earlier No machine access asks, once. */
  it("files a second ask on one platform, and grows an open one's work", async () => {
    const { product, work, tools } = await sitting();
    const other = await createTodo(product.id, "Refunds", BY_HUMAN);
    const key = { ...NO_MACHINE, title: "Create a Stripe test key", steps: [{ text: "create a restricted key in Stripe's test mode" }] };
    const first = JSON.parse(await tool(tools, "file_ask")!.run({ ...key, for: [work.ref] } as never));
    const handed = JSON.parse(await tool(tools, "file_ask")!.run({ ...key, platform: " stripe ", for: [other.ref] } as never));
    expect(handed).toMatchObject({ notFiledYet: key.title, samePlatform: [expect.objectContaining({ ref: first.ref, state: "open" })] });
    expect(handed.openAsks).toBeUndefined();
    const second = JSON.parse(await tool(tools, "file_ask")!.run({ ...key, platform: " stripe ", for: [other.ref] } as never));
    expect(second.ref).not.toBe(first.ref);
    expect(second.samePlatform).toEqual([expect.objectContaining({ ref: first.ref })]);
    const grown = JSON.parse(
      await tool(tools, "show_ask_working")!.run({ ask: first.ref, ...NO_MACHINE, for: [other.ref] } as never),
    );
    expect(grown.holds.sort()).toEqual([work.ref, other.ref].sort());
    expect((await needsOf(other.id)).needs.map((t) => t.ref).sort()).toEqual([first.ref, second.ref].sort());
  });

  /* AFK-568, AFK-601: a sibling product's work waits on an ask its client already has open. */
  it("lets a sibling product's work wait on an open ask of its client's", async () => {
    const client = await createClient(`Asks ${Math.random().toString(36).slice(2)}`);
    const make = async (name: string) => {
      const product = await createProduct(`${name} ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
      await setProductRole(product.id, "ops_manager", true);
      const ops = await createSession("product", product.id, "Readiness", "ops_manager");
      const work = await createTodo(product.id, "Take payments", BY_HUMAN);
      return { product, work, tools: await productTools(product.id, ops.id) };
    };
    const shop = await make("Shop");
    const acme = await make("Acme");
    const key = { ...NO_MACHINE, title: "Create a Stripe test key", steps: [{ text: "create a restricted key in Stripe's test mode" }] };
    const first = JSON.parse(await tool(shop.tools, "file_ask")!.run({ ...key, for: [shop.work.ref] } as never));

    const waited = JSON.parse(
      await tool(acme.tools, "wait_on_ask")!.run({ ask: first.ref, for: [acme.work.ref] } as never),
    );
    expect(waited).toMatchObject({ ref: first.ref, product: shop.product.name });
    expect(waited.holds.sort()).toEqual([shop.work.ref, acme.work.ref].sort());
    expect((await needsOf(acme.work.id)).needs.map((t) => t.ref)).toEqual([first.ref]);
    // Only this product's work, and only an open ask of this client's.
    await expect(async () =>
      tool(acme.tools, "wait_on_ask")!.run({ ask: first.ref, for: [shop.work.ref] } as never),
    ).rejects.toThrow(/on this product/);
    const stranger = await sitting();
    await expect(async () =>
      tool(stranger.tools, "wait_on_ask")!.run({ ask: first.ref, for: [stranger.work.ref] } as never),
    ).rejects.toThrow(/on this client's products/);
  });

  /* AFK-3311: two ops manager sessions live at once filed the same five asks for one todo. */
  it("hands an ask back once where its work already needs an open one, and files it the second time", async () => {
    const { product, ops, work, tools } = await sitting();
    const fileAsk = async (over: Record<string, unknown>) =>
      JSON.parse(await tool(tools, "file_ask")!.run({ ...WALL, title: "Carry the till", steps: [{ text: "carry it" }], for: [work.ref], ...over } as never));
    const first = await fileAsk({});
    expect(first).toMatchObject({ hold: "ask" });

    // A second session of the role, live at once, is handed the first's ask.
    const other = await createSession("product", product.id, "Readiness", "ops_manager");
    const otherTools = await productTools(product.id, other.id);
    const theirs = JSON.parse(
      await tool(otherTools, "file_ask")!.run({ ...WALL, title: "Move the till to the bar", steps: [{ text: "carry it" }], for: [work.ref] } as never),
    );
    expect(theirs.notFiledYet).toBe("Move the till to the bar");
    expect(theirs.openAsks).toEqual([
      { ref: first.ref, title: "Carry the till", platform: "Venue", check: null, pastes: [], filedBy: ops.id, holds: [work.ref] },
    ]);
    expect(theirs.note).toMatch(/show_ask_working, never as a new ask/);

    // The caller's own ask is handed back too, marked yours; a changed title is checked afresh.
    const mine = await fileAsk({ title: "Carry the till again" });
    expect(mine.openAsks).toEqual([expect.objectContaining({ ref: first.ref, yours: true })]);
    expect(await fileAsk({ title: "Carry the second till" })).toHaveProperty("notFiledYet");
    expect((await listOpenHolds(product.id)).map((t) => t.ref)).toEqual([first.ref]);

    // The same call again files, and the confirmation is spent once used.
    const second = await fileAsk({ title: "Carry the second till" });
    expect(second).toMatchObject({ hold: "ask", holds: [work.ref] });
    expect(second.ref).not.toBe(first.ref);
    const again = await fileAsk({ title: "Carry the second till" });
    expect(again.openAsks.map((a: { ref: string }) => a.ref).sort()).toEqual([first.ref, second.ref].sort());

    // An ask the user sent back says so.
    await sendBackAsk(BY_PLATFORM, first.ref, "the bar was locked", "Sent back: the bar was locked");
    const sent = await fileAsk({ title: "Unlock the bar" });
    expect(sent.openAsks.find((a: { ref: string }) => a.ref === first.ref).sentBack).toMatchObject({ reason: "the bar was locked" });
  });

  /* AFK-3311, AFK-4005: a paste slot collides on the card row it lands on, not the name alone. */
  it("refuses a paste slot that lands where an open ask's does, whatever work it holds", async () => {
    const { product, work, tools } = await sitting();
    const refunds = await createTodo(product.id, "Refunds", BY_HUMAN);
    // Behind another wall, so a second ask on Stripe is not handed back for its platform (AFK-7278).
    const OWNER = { ...NO_MACHINE, wall: "named_person", why: "Stripe keeps this to the account owner" };
    const keyAsk = (title: string, jobs: string[], forRef: string) =>
      tool(tools, "file_ask")!.run({
        ...OWNER,
        title,
        steps: [{ text: "Paste the key here.", paste: { name: "STRIPE_KEY", scope: "product", jobs } }],
        credential: { scope: "product", name: "STRIPE_KEY" },
        for: [forRef],
      } as never);
    const first = JSON.parse(await keyAsk("Stripe key for Dos", ["do"], work.ref));

    // A job in common is the same row, refused even for other work.
    await expect(async () => keyAsk("Stripe key again", ["do", "ops_manager"], refunds.ref)).rejects.toThrow(
      new RegExp(`${first.ref} \\("Stripe key for Dos"\\) is open and already pastes STRIPE_KEY[\\s\\S]*wait_on_ask[\\s\\S]*won't do`),
    );

    // The same name for other jobs is another row: handed back, never refused.
    const other = JSON.parse(await keyAsk("Stripe key for the ops manager", ["ops_manager"], work.ref));
    expect(other.openAsks).toEqual([
      expect.objectContaining({ ref: first.ref, check: expect.stringContaining("STRIPE_KEY"), pastes: [{ name: "STRIPE_KEY", scope: "product", jobs: ["do"] }] }),
    ]);
    expect(JSON.parse(await keyAsk("Stripe key for the ops manager", ["ops_manager"], work.ref))).toMatchObject({ hold: "ask" });

    // A plain slot is a text field since AFK-10867, so a new filing refuses one.
    const plain = tool(tools, "file_ask")!.run({
      ...OWNER,
      title: "Stripe account id",
      steps: [{ text: "Read the account id off the dashboard.", paste: { name: "STRIPE_ACCOUNT", plain: true } }],
      for: [refunds.ref],
    } as never);
    await expect(plain).rejects.toThrow(/plain slot is a text field now/);
  });

  /* AFK-3311: the asks come from the work, so a sibling's ask it waits on counts, and a client slot collides across products. */
  it("hands back a sibling's ask the work waits on, and refuses a client slot a sibling already pastes", async () => {
    const client = await createClient(`Asks ${Math.random().toString(36).slice(2)}`);
    const make = async (name: string) => {
      const product = await createProduct(`${name} ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
      await setProductRole(product.id, "ops_manager", true);
      const ops = await createSession("product", product.id, "Readiness", "ops_manager");
      const work = await createTodo(product.id, "Take payments", BY_HUMAN);
      return { product, work, tools: await productTools(product.id, ops.id) };
    };
    const shop = await make("Shop");
    const acme = await make("Acme");
    const clientKey = (title: string, jobs: string[]) => ({
      ...NO_MACHINE,
      title,
      steps: [{ text: "Paste the key here.", paste: { name: "CLIENT_STRIPE_KEY", scope: "client", jobs } }],
      credential: { scope: "client", name: "CLIENT_STRIPE_KEY" },
    });
    const first = JSON.parse(await tool(shop.tools, "file_ask")!.run({ ...clientKey("Stripe key", ["do"]), for: [shop.work.ref] } as never));
    await expect(async () =>
      tool(acme.tools, "file_ask")!.run({ ...clientKey("Stripe key for Acme", ["do"]), for: [acme.work.ref] } as never),
    ).rejects.toThrow(new RegExp(`${first.ref} .*CLIENT_STRIPE_KEY into a slot on the client's Credentials card`));

    await tool(acme.tools, "wait_on_ask")!.run({ ask: first.ref, for: [acme.work.ref] } as never);
    const handed = JSON.parse(
      await tool(acme.tools, "file_ask")!.run({ ...WALL, title: "Carry the till", steps: [{ text: "carry it" }], for: [acme.work.ref] } as never),
    );
    expect(handed.openAsks).toEqual([expect.objectContaining({ ref: first.ref, product: shop.product.name, holds: [acme.work.ref] })]);
  });

  it("gives an ask filed before the gate its working", async () => {
    const { product, work, tools } = await sitting();
    const old = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Stripe key",
      body: "",
      action: "mint a key",
      check: null,
      filedBy: { creator: "agent" },
      forTodos: [work.ref],
    })).hold;
    let asks = JSON.parse(await tool(tools, "read_asks")!.run({} as never));
    expect(asks.holds[0].wall).toBeNull();
    await tool(tools, "show_ask_working")!.run({ ask: old.ref, ...NO_MACHINE } as never);
    asks = JSON.parse(await tool(tools, "read_asks")!.run({} as never));
    expect(asks.holds[0].wall).toBe("No machine access · Stripe");
    expect((await getTodo(old.id))!.askWorking).toMatchObject({ wall: "not_invited", platform: "Stripe" });
  });

  it("files an ask as steps, refuses a paragraph or a stray paste slot, and rewrites one filed before steps (AFK-684)", async () => {
    const { product, work, tools } = await sitting();
    const filed = JSON.parse(
      await tool(tools, "file_ask")!.run({
        ...NO_MACHINE,
        title: "Make a Stripe restricted key for test mode",
        steps: [
          { text: "Open [API keys in test mode](https://dashboard.stripe.com/test/apikeys)." },
          { text: "Press **Create restricted key**, copy it, and paste it here.", paste: { name: "STRIPE_TEST_KEY", scope: "product", jobs: ["do"] } },
        ],
        credential: { scope: "product", name: "STRIPE_TEST_KEY" },
        due: "2026-10-20",
        for: [work.ref],
      } as never),
    );
    expect(filed.steps).toHaveLength(2);
    expect(filed.check).toBe("closes itself once STRIPE_TEST_KEY is on this product's Credentials card");
    const ask = (await getTodo(filed.ref))!;
    expect(ask.askSteps![1].paste).toEqual({ name: "STRIPE_TEST_KEY", scope: "product", jobs: ["do"] });
    expect(ask.askDue).toBe("2026-10-20T00:00:00.000Z");
    expect(ask.holdAction).toBeNull();
    // close_todo runs the check too: not on the card yet, so it stays open.
    await expect(async () => tool(tools, "close_todo")!.run({ todo_id: filed.ref, outcome: "done" } as never)).rejects.toThrow(
      /not there yet: STRIPE_TEST_KEY is not on this product's Credentials card yet/,
    );
    expect((await getTodo(filed.ref))!.state).toBe("open");
    // Won't do is never gated.
    await tool(tools, "close_todo")!.run({ todo_id: filed.ref, outcome: "wont_do" } as never);
    expect((await getTodo(filed.ref))!.outcome).toBe("wont_do");

    const file = (over: object) =>
      tool(tools, "file_ask")!.run({ ...WALL, title: "x", steps: [{ text: "carry it" }], for: [work.ref], ...over } as never);
    await expect(async () => file({ steps: [{ text: "x".repeat(301) }] })).rejects.toThrow(/at most 300/);
    await expect(async () => file({ steps: [] })).rejects.toThrow(/1 to 8 steps/);
    await expect(async () =>
      file({ steps: [{ text: "paste it", paste: { name: "STRIPE_TEST_KEY", scope: "product", jobs: ["do"] } }] }),
    ).rejects.toThrow(/credential check for that same name/);
    await expect(async () => file({ credential: { scope: "product", name: "not a var" } })).rejects.toThrow(/environment variable/);
    // AFK-4005: a slotless check on a variable already on the card would pass at once; a slot makes it wait for its jobs' row.
    await createCredential({ productId: product.id }, "KUBECONFIG", ["do"], `/nonexistent/${product.id}/kubeconfig`);
    await expect(async () => file({ credential: { scope: "product", name: "KUBECONFIG" } })).rejects.toThrow(
      /KUBECONFIG is already on this product's Credentials card, so a credential check on it with no paste slot would pass the moment the ask is filed/,
    );
    const slotted = JSON.parse(
      await file({
        credential: { scope: "product", name: "KUBECONFIG" },
        steps: [{ text: "Paste the ops manager's kubeconfig here.", paste: { name: "KUBECONFIG", scope: "product", jobs: ["ops_manager"] } }],
      }),
    );
    await expect(async () =>
      tool(tools, "show_ask_working")!.run({ ask: slotted.ref, ...WALL, steps: [{ text: "Carry it." }] } as never),
    ).rejects.toThrow(/KUBECONFIG is already on this product's Credentials card/);

    // Filed before steps: its one action reads as one step, owed a rewrite.
    const old = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Carry the till",
      body: "",
      action: "carry the till to the bar",
      check: null,
      filedBy: { creator: "agent" },
      forTodos: [work.ref],
    })).hold;
    const owed = async () =>
      JSON.parse((await tool(tools, "read_asks")!.run({} as never)) as string).holds.find((h: { ref: string }) => h.ref === old.ref);
    expect(await owed()).toMatchObject({ steps: [{ text: "carry the till to the bar" }], stepsOwed: expect.any(String) });
    await tool(tools, "show_ask_working")!.run({ ask: old.ref, ...WALL, steps: [{ text: "Lift the till." }, { text: "Carry it to the bar." }] } as never);
    const rewritten = await owed();
    expect(rewritten.steps.map((s: { text: string }) => s.text)).toEqual(["Lift the till.", "Carry it to the bar."]);
    expect(rewritten.stepsOwed).toBeUndefined();
    expect((await getTodo(old.ref))!.holdAction).toBeNull();
  });

  it("files a slotless credential check on a variable whose only row is retired (AFK-12269)", async () => {
    const { product, work, tools } = await sitting();
    // A retired row (AFK-11139) reaches nobody, so the check waits for a live one; AFK-4005's case keeps a live row's refusal.
    await createCredential({ productId: product.id }, "LAPSED_KEY", ["do"], `/nonexistent/${product.id}/lapsed`, [work.id]);
    await lapseTodoCredentials(work.id);
    const filed = JSON.parse(
      await tool(tools, "file_ask")!.run({
        ...WALL,
        title: "Paste the lapsed key",
        steps: [{ text: "carry it" }],
        credential: { scope: "product", name: "LAPSED_KEY" },
        for: [work.ref],
      } as never),
    );
    expect(filed.check).toBe("closes itself once LAPSED_KEY is on this product's Credentials card");
  });

  it("hands an ask back on the ops manager's own re-check, for good", async () => {
    const { product, work, tools } = await sitting();
    await queue([work.id]);
    const ask = JSON.parse(
      await tool(tools, "file_ask")!.run({ ...NO_MACHINE, title: "Stripe key", steps: [{ text: "create the key" }], for: [work.ref] } as never),
    );
    const back = JSON.parse(
      await tool(tools, "hand_back_ask")!.run({ ask: ask.ref, reason: "a token I hold can mint it now" } as never),
    );
    expect(back).toMatchObject({ ref: ask.ref, handedBack: true, readied: true });
    const now = (await getTodo(ask.ref))!;
    expect(now).toMatchObject({ hold: null, holdAction: null, handedBackBy: "ops_manager" });
    // Filed by the ops manager, it is upkeep, and went into upkeep's order (AFK-1184).
    expect(now.upkeepPosition).not.toBeNull();
    expect(now.readinessAskedAt).not.toBeNull();
    expect(now.body).toMatch(/\*\*Handed back as work\*\* by the ops manager.*can mint it now\. It was an ask \(No machine access, Stripe\): create the key/);
    expect(now.askWorking?.wall).toBe("not_invited");
    // Its work still needs it.
    expect((await needsOf(work.id)).needs.map((t) => t.ref)).toEqual([ask.ref]);
    expect(await listOpenHolds(product.id)).toEqual([]);
    await expect(async () => await setTodoHold(now.id, "ask", "again", null)).rejects.toThrow(/handed back as work/);
    await expect(async () =>
      tool(tools, "hand_back_ask")!.run({ ask: ask.ref, reason: "again" } as never),
    ).rejects.toThrow(/is not an ask/);
  });
});

const WALL = {
  wall: "physical",
  platform: "Venue",
  why: "the till has to be carried to the bar",
  tried: "nothing can carry a till",
};

const NO_MACHINE = {
  wall: "not_invited",
  platform: "Stripe",
  why: "Stripe issues a restricted key only to an account administrator",
  tried: "no Stripe key in the vaults, and no token held can mint one; https://docs.stripe.com/api/restricted_keys makes one only with a secret key",
};

/*
 * AFK-411: a product's 24 September opening slide said five journeys when
 * there were six, and nothing could correct it. `edit_slide` does, on the
 * ids `read_deck` hands back — and refuses an answered slide and one off
 * this product's current deck.
 */
describe("edit_slide", () => {
  async function aDeck(assemblingHere = false) {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const deck = await createDeck(product.id, assemblingHere ? { sessionId: pm.id } : {});
    const tools = await productTools(product.id, pm.id);
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({
        kind: "note",
        title: "What this covers",
        line: "Five journeys, two proposals.",
      } as never),
    );
    return { product, pm, deck, tools, slide };
  }

  it("corrects only the fields it is given, even while the deck is still being assembled", async () => {
    const { tools, slide } = await aDeck(true);
    const edited = JSON.parse(
      await tool(tools, "edit_slide")!.run({ slide: slide.id, line: "Six journeys, two proposals." } as never),
    );
    expect(edited).toMatchObject({ id: slide.id, title: "What this covers", line: "Six journeys, two proposals." });
    expect((await getSlide(slide.id))!.line).toBe("Six journeys, two proposals.");
  });

  it("names no length anywhere the presenter reads, and keeps its bounds as silent backstops (AFK-469)", async () => {
    const { tools } = await aDeck();
    for (const name of ["add_slide", "edit_slide"]) {
      const t = tool(tools, name)!;
      const served = JSON.stringify(z.toJSONSchema(z.object(t.schema)));
      for (const text of [t.description, served]) {
        expect(text).not.toMatch(/characters|maxLength|maxItems|max \d/);
        expect(text).not.toContain(String(SLIDE_TITLE_MAX));
        expect(text).not.toContain(String(SLIDE_LINE_MAX));
      }
      expect(t.description).not.toMatch(/account of it/);
      expect(t.description).toMatch(/coming in cold/);
    }
    const points = tool(tools, "add_slide")!.schema.points as z.ZodTypeAny;
    expect(points.safeParse(["A tab is a table's running bill."]).success).toBe(true);
    expect(points.safeParse(Array.from({ length: SLIDE_POINTS_MAX + 1 }, () => "x")).success).toBe(false);
    expect(points.safeParse(["x".repeat(SLIDE_POINT_MAX + 1)]).success).toBe(false);
  });

  it("puts points on a slide, and read_deck returns them (AFK-469)", async () => {
    const { tools, slide } = await aDeck();
    await tool(tools, "edit_slide")!.run({ slide: slide.id, points: ["Enrolment code: 481 223"] } as never);
    const read = JSON.parse(await tool(tools, "read_deck")!.run({} as never));
    expect(read.slides[0].points).toEqual(["Enrolment code: 481 223"]);
  });

  it("is bounded as add_slide is", async () => {
    const { tools } = await aDeck();
    const schema = tool(tools, "edit_slide")!.schema;
    const title = schema.title as z.ZodString;
    const line = schema.line as z.ZodString;
    expect(title.safeParse("x".repeat(SLIDE_TITLE_MAX)).success).toBe(true);
    expect(title.safeParse("x".repeat(SLIDE_TITLE_MAX + 1)).success).toBe(false);
    expect(line.safeParse("x".repeat(SLIDE_LINE_MAX + 1)).success).toBe(false);
  });

  it("refuses a slide the user answered — the record stands as it was shown", async () => {
    const { tools } = await aDeck();
    const proposal = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "roadmap", title: "Bolt-on", line: "A per-venue add-on." } as never),
    );
    await tool(tools, "record_demo_outcome")!.run({ slide: proposal.id, outcome: "accepted" } as never);
    await expect(async () => tool(tools, "edit_slide")!.run({ slide: proposal.id, line: "Per till." } as never)).rejects.toThrow(
      /already answered/,
    );
    expect((await getSlide(proposal.id))!.line).toBe("A per-venue add-on.");
  });

  /* The case this was filed for, as the live run found it: the count on the
     opening note is noticed after the user has moved past it, and moving
     past a note writes `noted` — passing it, not answering it. */
  it("still corrects a note the user has already moved past", async () => {
    const { deck, tools, slide } = await aDeck();
    const next = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "note", title: "Table service", line: "Two tills." } as never),
    );
    await placeInSitting(deck.id, slide.id);
    await placeInSitting(deck.id, next.id);
    expect((await getSlide(slide.id))!.outcome).toBe("noted");

    await tool(tools, "edit_slide")!.run({ slide: slide.id, line: "Six journeys, two proposals." } as never);
    expect(await getSlide(slide.id)).toMatchObject({ line: "Six journeys, two proposals.", outcome: "noted" });
  });

  it("refuses a slide of another product's deck", async () => {
    const mine = await aDeck();
    const theirs = await aDeck();
    await expect(async () =>
      tool(mine.tools, "edit_slide")!.run({ slide: theirs.slide.id, line: "Six." } as never),
    ).rejects.toThrow(/no slide .* on this deck/);
    expect((await getSlide(theirs.slide.id))!.line).toBe("Five journeys, two proposals.");
  });

  it("refuses a slide of this product's past deck — its carried copy is the one to fix", async () => {
    const { product, tools, slide } = await aDeck();
    await createDeck(product.id);
    await expect(async () => tool(tools, "edit_slide")!.run({ slide: slide.id, line: "Six." } as never)).rejects.toThrow(
      /no slide .* on this deck/,
    );
  });

  it("is withheld from a non-product_manager session", async () => {
    const { product } = await aDeck();
    const explorer = await createSession("product", product.id, "Just looking");
    expect(tool(await productTools(product.id, explorer.id), "edit_slide")).toBeUndefined();
  });
});

/*
 * AFK-1853: a deck rehearses, records and screenshots nothing. The rehearsal
 * agent's tools stayed served for a release, each refusing in words, and
 * AFK-3480 took them away with add_slide's journey, still, brief and drive.
 */
describe("decks without journeys or stills (AFK-1853, AFK-3480)", () => {
  async function aDeckOpen() {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id, { sessionId: pm.id });
    return { product, tools: await productTools(product.id, pm.id) };
  }

  it("serves no rehearsal tool to the product manager", async () => {
    const { tools } = await aDeckOpen();
    for (const name of ["read_journey", "save_journey_script", "attach_recording", "hold_over_slide"]) {
      expect(tool(tools, name), name).toBeUndefined();
    }
  });

  it("takes no journey or still kind, and no brief, steps or drive, on add_slide or edit_slide", async () => {
    const { tools } = await aDeckOpen();
    const kind = tool(tools, "add_slide")!.schema.kind as z.ZodTypeAny;
    expect(kind.safeParse("journey").success).toBe(false);
    expect(kind.safeParse("still").success).toBe(false);
    expect(kind.safeParse("note").success).toBe(true);
    for (const name of ["add_slide", "edit_slide"]) {
      for (const field of ["brief", "steps", "drive_from"]) expect(tool(tools, name)!.schema, `${name}.${field}`).not.toHaveProperty(field);
    }
  });

  it("reads no drive, clip or rehearsal room back on read_deck", async () => {
    const { tools } = await aDeckOpen();
    const deck = JSON.parse(await tool(tools, "read_deck")!.run({} as never));
    expect(deck).not.toHaveProperty("savedDrives");
    expect(deck).not.toHaveProperty("rehearsals");
  });
});

describe("record_demo_outcome", () => {
  it("is offered to a product_manager session on a role-on product, and writes what it is told onto the slide", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const tools = await productTools(product.id, pm.id);
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "roadmap", title: "Bolt-on pricing", line: "A per-venue add-on." } as never),
    );

    const recordTool = tool(tools, "record_demo_outcome");
    expect(recordTool).toBeDefined();
    const answered = JSON.parse(await recordTool!.run({ slide: slide.id, outcome: "rejected", note: "too soon" } as never));
    expect(answered).toMatchObject({ outcome: "rejected", note: "too soon" });
    expect(await getSlide(slide.id)).toMatchObject({ outcome: "rejected" });
  });

  /* AFK-382: an unattended assembly answered its own roadmap deck in live
     verification, which held it — so both tools refuse the session
     assembling a deck until that assembly settles, and lift after. */
  it("refuses to answer the deck this session is still assembling, and lifts once it settles", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id, { sessionId: pm.id });
    const tools = await productTools(product.id, pm.id);
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "roadmap", title: "Bolt-on", line: "A per-venue add-on." } as never),
    );
    await expect(async () =>
      tool(tools, "record_demo_outcome")!.run({ slide: slide.id, outcome: "redirected" } as never),
    ).rejects.toThrow(/still being assembled/);
    expect((await getSlide(slide.id))!.outcome).toBeNull();

    await settleAssemblyOnRest(pm.id, "finished");
    await tool(tools, "record_demo_outcome")!.run({ slide: slide.id, outcome: "accepted" } as never);
    expect((await getSlide(slide.id))!.outcome).toBe("accepted");
  });

  /* AFK-448: a preparation the user stepped into may start with what it has. */
  it("lifts the refusal on a deck the user has joined, while it is still unsettled", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id, { sessionId: pm.id });
    const tools = await productTools(product.id, pm.id);
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "roadmap", title: "Bolt-on", line: "A per-venue add-on." } as never),
    );
    await expect(async () =>
      tool(tools, "record_demo_outcome")!.run({ slide: slide.id, outcome: "accepted" } as never),
    ).rejects.toThrow(/still being assembled/);
    await joinAssembly(pm.id);
    await tool(tools, "record_demo_outcome")!.run({ slide: slide.id, outcome: "accepted" } as never);
  });

  it("accepts \"noted\" for a note slide with no accept/reject to make", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    await createDeck(product.id);
    const tools = await productTools(product.id, pm.id);
    const slide = JSON.parse(
      await tool(tools, "add_slide")!.run({ kind: "note", title: "Return", line: "Up $40 this week." } as never),
    );
    await tool(tools, "record_demo_outcome")!.run({ slide: slide.id, outcome: "noted" } as never);
    expect(await getSlide(slide.id)).toMatchObject({ outcome: "noted" });
  });

  it("is withheld from a product_manager session when the role is off", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const pm = await createSession("product", product.id, "Demo", "product_manager");
    const tools = await productTools(product.id, pm.id);
    expect(tool(tools, "record_demo_outcome")).toBeUndefined();
  });

  it("is withheld from a non-product_manager session on a role-on product", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const explorer = await createSession("product", product.id, "Just looking");
    const tools = await productTools(product.id, explorer.id);
    expect(tool(tools, "record_demo_outcome")).toBeUndefined();
  });
});

/*
 * AFK-344; AFK-1190: `place_epic` is the product manager's own reach into
 * its product's order — an epic's row on the Roadmap, placed or moved as a
 * person's drag is, and never a row with no epic. Gated exactly as
 * `read_alerts` is — this session's own job, on a product
 * with that role on.
 */
describe("place_epic", () => {
  function placeTool(tools: HarnessTool[]) {
    return tool(tools, "place_epic");
  }

  /** This product's placed rows, in the hand order. */
  async function placed(productId: string) {
    return (await listPlacements([productId])).filter((p) => p.position !== null).map((p) => p.key);
  }

  /** AFK-380's first-sitting guard: hold one so the rest of a test can place. */
  async function holdASitting(productId: string) {
    const deck = await createDeck(productId);
    await holdCurrentDeck(productId);
    return deck;
  }

  /** A product with its product manager on, and an epic with one open member. */
  async function world(opts: { held?: boolean } = {}) {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    if (opts.held !== false) await holdASitting(product.id);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const tools = await productTools(product.id, pm.id);
    const run = async (args: object) => JSON.parse(await placeTool(tools)!.run(args as never));
    const epicWith = async (title: string) => {
      const epic = await createEpic({ productId: product.id, title });
      const todo = await createTodo(product.id, `${title}'s work`, BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, todo.id, epic.id);
      return { epic, todo };
    };
    return { product, pm, tools, run, epicWith };
  }

  it("refuses before this product's first sitting has been held", async () => {
    const { product, tools, epicWith } = await world({ held: false });
    const { epic } = await epicWith("A");
    await expect(async () => placeTool(tools)!.run({ epic: epic.ref } as never)).rejects.toThrow(/sitting/);
    expect(await listPlacements([product.id])).toEqual([]);
  });

  it("opens at a first sitting once the user reaches the end of a deck they attended, slides still open", async () => {
    const { product, tools, run, epicWith } = await world({ held: false });
    const { epic } = await epicWith("A");
    const deck = await createDeck(product.id);
    const answered = await addSlide(deck.id, { kind: "by_eye", title: "One", line: "Look" });
    await addSlide(deck.id, { kind: "by_eye", title: "Two", line: "Left open" });
    await answerSlide(answered.id, "accepted", null);
    await expect(async () => placeTool(tools)!.run({ epic: epic.ref } as never)).rejects.toThrow(/roadmap has not reached/);

    await reachSittingEnd(deck.id);
    expect((await run({ epic: epic.ref })).inOrder).toBe(true);
    expect(await hasHeldDeck(product.id)).toBe(false);
  });

  it("is absent from a Do's surface, from another role's, and from a product manager's on a role-off product", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    expect(placeTool(await productTools(product.id, "some-session-id"))).toBeUndefined();
    expect(placeTool(await productTools(product.id, pm.id))).toBeUndefined();
    await setProductRole(product.id, "product_manager", true);
    const tech = await createSession("product", product.id, "Tech lead wake", "tech_lead");
    expect(placeTool(await productTools(product.id, tech.id))).toBeUndefined();
    expect(tool(await productTools(product.id, tech.id), "read_roadmap")).toBeUndefined();
    expect(tool(await productTools(product.id, pm.id), "ready_todo")).toBeUndefined();
  });

  it("places the epic's row, and any need's row that takes no further decision, just ahead", async () => {
    const { product, run, epicWith } = await world();
    const { epic, todo } = await epicWith("A");
    const need = await alone(product.id, "a plain need");
    await addTodoNeed(BY_PLATFORM, todo.ref, need.ref);

    const result = await run({ epic: epic.ref });
    expect(result).toMatchObject({ epic: epic.ref, inOrder: true, placed: true, movedBack: false, alsoPlaced: [need.ref] });
    expect(await placed(product.id)).toEqual([rowKeyOf(need), `epic:${epic.id}`]);
    // AFK-381: the record the Managers tab reads.
    const activity = await productManagerActivity(product.id, null);
    expect(activity.placed.map((p) => [p.epicId, p.where])).toEqual([[epic.id, "end"]]);
    expect(activity.movedBack).toEqual([]);
    // Who moved it is kept on the row.
    expect((await listPlacements([product.id])).find((p) => p.key === `epic:${epic.id}`)).toMatchObject({
      movedBy: "product_manager",
      movedBackWhy: null,
    });
  });

  it("places another product's epic that holds this product's work, on this Roadmap only", async () => {
    const { product, run } = await world();
    const home = await createProduct(`Home ${Math.random().toString(36).slice(2)}`);
    const epic = await createEpic({ productId: home.id, title: "Shared" });
    const here = await createTodo(product.id, "this product's part", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, here.id, epic.id);
    await run({ epic: epic.ref });
    expect(await placed(product.id)).toEqual([`epic:${epic.id}`]);
    expect(await placed(home.id)).toEqual([]);
  });

  it("refuses a todo, an epic with no work here, and an iced epic", async () => {
    const { product, tools, epicWith } = await world();
    const go = (args: object) => placeTool(tools)!.run(args as never);
    const loose = await createTodo(product.id, "no epic", BY_HUMAN);
    await expect(async () => go({ epic: loose.ref })).rejects.toThrow(/no exploration filed: a person places it/);

    const elsewhere = await createProduct(`Foreign ${Math.random().toString(36).slice(2)}`);
    const theirs = await createEpic({ productId: elsewhere.id, title: "Theirs" });
    await setTodoEpic(BY_PLATFORM, (await createTodo(elsewhere.id, "theirs", BY_HUMAN)).id, theirs.id);
    await expect(async () => go({ epic: theirs.ref })).rejects.toThrow(/no open work on this product/);

    const iced = await epicWith("Iced");
    await setRowIced(BY_PLATFORM, product.id, `epic:${iced.epic.id}`, true);
    await expect(async () => go({ epic: iced.epic.ref })).rejects.toThrow(/thawing it is theirs/);
    expect(await placed(product.id)).toEqual([]);
  });

  /*
   * AFK-12885: a need that takes a decision no longer refuses the placing,
   * which until then refused here with that need's word: the row is placed,
   * the need left as it was, and the answer names it.
   */
  describe("a need that takes a decision", () => {
    it.each(DECISION_WORDS)("places an epic, a milestone and a lone todo where the need is %s, and names it waiting", async (why) => {
      const { product, run, epicWith } = await world();
      const plain = await alone(product.id, "a plain need");
      const need = await needTakingDecision(product.id, why);
      const before = await decisionStanding(need.id);
      const waiting = [`${need.ref} (${why})`];

      const { epic, todo } = await epicWith("Gated");
      await addTodoNeed(BY_PLATFORM, todo.ref, plain.ref);
      await addTodoNeed(BY_PLATFORM, todo.ref, need.ref);
      expect(await run({ epic: epic.ref })).toMatchObject({ placed: true, alsoPlaced: [plain.ref], waitingOnADecision: waiting });

      const milestone = await createTodo(product.id, "Milestone: shipped", BY_HUMAN);
      await setMilestone(BY_PLATFORM, milestone.id, true);
      await addTodoNeed(BY_PLATFORM, milestone.ref, need.ref);
      expect(await run({ epic: milestone.ref })).toMatchObject({ placed: true, waitingOnADecision: waiting });

      const explorer = await createSession("product", product.id, "Explore");
      const lone = await createTodo(product.id, "the exploration's lone fix", { creator: "agent", sessionId: explorer.id });
      await addTodoNeed(BY_PLATFORM, lone.ref, need.ref);
      expect(await run({ epic: lone.ref })).toMatchObject({ placed: true, waitingOnADecision: waiting });

      expect(await placed(product.id)).toEqual([rowKeyOf(plain), `epic:${epic.id}`, `milestone:${milestone.id}`, `todo:${lone.id}`]);
      expect(await decisionStanding(need.id)).toEqual(before);
    });
  });

  /* AFK-10210: where the product manager is on, an exploration no longer places what it files, so the product manager places its lone todo. */
  it("places a lone todo an exploration filed as an item of its own, and no other lone todo", async () => {
    const { product, run, tools, epicWith } = await world();
    const explorer = await createSession("product", product.id, "Explore");
    const doer = await createSession("todo", (await createTodo(product.id, "a Do's own", BY_HUMAN)).id, "Do", "do");
    const filed = await createTodo(product.id, "the exploration's", { creator: "agent", sessionId: explorer.id });
    const found = await createTodo(product.id, "a Do's find", { creator: "agent", sessionId: doer.id });
    const { epic } = await epicWith("A");
    await run({ epic: epic.ref });
    expect(await run({ epic: filed.ref, at: "front" })).toMatchObject({ epic: filed.ref, placed: true, inOrder: true });
    expect(await placed(product.id)).toEqual([`todo:${filed.id}`, `epic:${epic.id}`]);
    expect((await productManagerActivity(product.id, null)).placed.map((p) => [p.epicId, p.todoId, p.where])).toEqual([
      [epic.id, null, "end"],
      [null, filed.id, "front"],
    ]);
    const go = (args: object) => placeTool(tools)!.run(args as never);
    await expect(async () => go({ epic: found.ref })).rejects.toThrow(/no exploration filed: a person places it/);
    const joined = await createTodo(product.id, "the exploration's, in an epic", { creator: "agent", sessionId: explorer.id });
    await setTodoEpic(BY_PLATFORM, joined.id, epic.id);
    await expect(async () => go({ epic: joined.ref })).rejects.toThrow(/is in an epic: place that epic/);
  });

  /* AFK-616; AFK-1190: the end by default, the front or ahead of another epic when told, and a move back only with a why. */
  it("moves within the order, and moves an epic back only saying why", async () => {
    const { product, tools, run, epicWith } = await world();
    const a = (await epicWith("A")).epic;
    const b = (await epicWith("B")).epic;
    const c = (await epicWith("C")).epic;
    const name = new Map([a, b, c].map((e) => [`epic:${e.id}`, e.title]));
    const order = async () => (await placed(product.id)).map((k) => name.get(k));

    for (const e of [a, b, c]) await run({ epic: e.ref });
    expect(await order()).toEqual(["A", "B", "C"]);

    // Already placed, at the end by default: a move to the end is a move back.
    await expect(async () => placeTool(tools)!.run({ epic: a.ref } as never)).rejects.toThrow(/say why/);
    // Up the order needs no why.
    expect((await run({ epic: c.ref, at: "front" })).movedBack).toBe(false);
    expect(await order()).toEqual(["C", "A", "B"]);
    expect((await run({ epic: b.ref, before: a.ref })).moved).toBe(true);
    expect(await order()).toEqual(["C", "B", "A"]);
    // Where it already is: nothing moves.
    expect((await run({ epic: b.ref, before: a.ref })).moved).toBe(false);

    // Later in the order, with a why, which the row keeps.
    await expect(async () => placeTool(tools)!.run({ epic: c.ref, before: a.ref } as never)).rejects.toThrow(/say why/);
    expect((await run({ epic: c.ref, before: a.ref, why: "B's demo comes first" })).movedBack).toBe(true);
    expect(await order()).toEqual(["B", "C", "A"]);
    expect((await listPlacements([product.id])).find((p) => p.key === `epic:${c.id}`)!.movedBackWhy).toBe("B's demo comes first");

    // Out of the order, with a why.
    await expect(async () => placeTool(tools)!.run({ epic: a.ref, at: "out" } as never)).rejects.toThrow(/say why/);
    expect((await run({ epic: a.ref, at: "out", why: "Waits for the venue's answer" })).inOrder).toBe(false);
    expect(await order()).toEqual(["B", "C"]);

    // *Since you last answered* lists what it placed and what it moved back, each with its why.
    const activity = await productManagerActivity(product.id, null);
    expect(activity.movedBack.map((m) => [m.epicId, m.why, m.out])).toEqual([
      [c.id, "B's demo comes first", false],
      [a.id, "Waits for the venue's answer", true],
    ]);
    expect(activity.placed.map((p) => [p.epicId, p.where])).toEqual([
      [a.id, "end"],
      [b.id, "end"],
      [c.id, "end"],
      [c.id, "front"],
      [b.id, "before"],
    ]);
  });

  /* AFK-12521: a milestone is placed as an epic is, only once it has held work, and holds the epics put into it. */
  it("places a milestone once it has held work, puts an epic into one, and writes its roadmap position", async () => {
    const { product, pm, tools, run, epicWith } = await world();
    const go = (args: object) => placeTool(tools)!.run(args as never);
    const milestoneOn = async (title: string) => {
      const m = await createTodo(product.id, title, BY_HUMAN);
      await setMilestone(BY_PLATFORM, m.id, true);
      return m;
    };
    const first = await milestoneOn("The shop takes orders");
    const later = await milestoneOn("The shop ships");
    const { epic, todo } = await epicWith("Orders");

    // Never held work: refused, saying to put its epics in first.
    await expect(async () => go({ epic: first.ref })).rejects.toThrow(/never held work.*put its epics into it first/);
    // A position alone places nothing, so a milestone waiting for work keeps its place in the roadmap.
    expect(await run({ epic: later.ref, roadmap_position: 2 })).toEqual({ milestone: later.ref, roadmapPosition: 2, inOrder: false, placed: false });
    expect(await placed(product.id)).toEqual([]);
    // Into a milestone: the epic's open todos become its needs, added by this session, and the milestone holds the epic.
    expect(await run({ epic: epic.ref, into: first.ref })).toEqual({ epic: epic.ref, into: first.ref, added: [todo.ref] });
    expect((await needsOf(first.id)).needs.map((n) => n.id)).toEqual([todo.id]);
    const adder = (await connection.db.prepare("SELECT added_by_session_id AS s FROM todo_needs WHERE todo_id = ?").get(first.id)) as { s: string };
    expect(adder.s).toBe(pm.id);
    expect(await milestoneOfEpic(epic.id)).toBe(first.id);
    expect(await placed(product.id)).toEqual([]);
    // Held work now: placed as its row, with its position.
    expect(await run({ epic: first.ref, at: "end", roadmap_position: 1 })).toMatchObject({ epic: first.ref, placed: true, inOrder: true, roadmapPosition: 1 });
    expect(await placed(product.id)).toEqual([`milestone:${first.id}`]);
    expect(Object.fromEntries(await roadmapPositions(product.id))).toEqual({ [first.id]: 1, [later.id]: 2 });
    // An epic placed ahead of a milestone, named by `before`.
    const b = (await epicWith("Before")).epic;
    await run({ epic: b.ref, before: first.ref });
    expect(await placed(product.id)).toEqual([`epic:${b.id}`, `milestone:${first.id}`]);
    // Its work all closed done has held work: placed.
    const reached = await milestoneOn("The shop opened");
    const built = await createTodo(product.id, "Opening hours", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, reached.id, built.id);
    await setTodoState(BY_PLATFORM, built.id, "closed", "done");
    expect(await run({ epic: reached.ref })).toMatchObject({ placed: true });
    // *Since you last answered* names the milestone it placed.
    expect((await productManagerActivity(product.id, null)).placed.map((p) => p.todoId)).toEqual(expect.arrayContaining([first.id, reached.id]));

    // Refusals: into with at, into naming no milestone, a position on an epic, into a todo's ref.
    await expect(async () => go({ epic: epic.ref, into: first.ref, at: "front" })).rejects.toThrow(/without at or before/);
    await expect(async () => go({ epic: epic.ref, into: todo.ref })).rejects.toThrow(/into names no open milestone/);
    await expect(async () => go({ epic: epic.ref, roadmap_position: 3 })).rejects.toThrow(/names no open milestone/);
    await expect(async () => go({ epic: todo.ref, into: first.ref })).rejects.toThrow(/names no epic/);
  });

  it("gates putting an epic into a milestone on the roadmap reaching the user, but not a position alone", async () => {
    const { product, tools, run, epicWith } = await world({ held: false });
    const m = await createTodo(product.id, "The shop takes orders", BY_HUMAN);
    await setMilestone(BY_PLATFORM, m.id, true);
    const { epic } = await epicWith("Orders");
    await expect(async () => placeTool(tools)!.run({ epic: epic.ref, into: m.ref } as never)).rejects.toThrow(/roadmap has not reached/);
    expect((await run({ epic: m.ref, roadmap_position: 1 })).roadmapPosition).toBe(1);
  });

  it("makes a todo add_todo files into an epic a milestone holds a need of that milestone", async () => {
    const { product, pm, tools, run, epicWith } = await world();
    const m = await createTodo(product.id, "The shop takes orders", BY_HUMAN);
    await setMilestone(BY_PLATFORM, m.id, true);
    const { epic } = await epicWith("Orders");
    await run({ epic: epic.ref, into: m.ref });
    const filed = JSON.parse(await tool(tools, "add_todo")!.run({ title: "Card payments", body: "Take a card.", epic: epic.ref } as never)) as { ref: string };
    const need = (await needsOf(m.id)).needs.find((n) => n.ref === filed.ref);
    expect(need).toBeDefined();
    const adder = (await connection.db.prepare("SELECT added_by_session_id AS s FROM todo_needs WHERE todo_id = ? AND needs_todo_id = ?").get(m.id, need!.id)) as { s: string };
    expect(adder.s).toBe(pm.id);
  });

  /* AFK-12524: a kick-off's close matches the roadmap to Plan by each milestone's roadmap position. */
  it("read_roadmap gives each milestone its roadmap position, a waiting one's included", async () => {
    const { product, pm, run, epicWith } = await world();
    const milestoneOn = async (title: string) => {
      const m = await createTodo(product.id, title, BY_HUMAN);
      await setMilestone(BY_PLATFORM, m.id, true);
      return m;
    };
    const first = await milestoneOn("The shop takes orders");
    const later = await milestoneOn("The shop ships");
    const unwritten = await milestoneOn("The shop opens a second till");
    const { epic } = await epicWith("Orders");
    await run({ epic: epic.ref, into: first.ref });
    await run({ epic: first.ref, at: "end", roadmap_position: 1 });
    await run({ epic: later.ref, roadmap_position: 2 });
    const rows = JSON.parse(await tool(await productTools(product.id, pm.id), "read_roadmap")!.run({} as never)).rows as { ref?: string; kind: string; state: string; roadmapPosition?: number }[];
    const of = (ref: string) => rows.find((r) => r.ref === ref);
    expect(of(first.ref)).toMatchObject({ kind: "milestone", state: "placed", roadmapPosition: 1 });
    expect(of(later.ref)).toMatchObject({ kind: "milestone", roadmapPosition: 2 });
    expect(of(later.ref)!.state).not.toBe("placed");
    expect(of(unwritten.ref)).toMatchObject({ kind: "milestone" });
    expect(of(unwritten.ref)).not.toHaveProperty("roadmapPosition");
  });

  it("read_roadmap says who moved each row last, and a person's move clears the why", async () => {
    const { product, pm, run, epicWith } = await world();
    const a = (await epicWith("A")).epic;
    const b = (await epicWith("B")).epic;
    await run({ epic: a.ref });
    await run({ epic: b.ref });
    await run({ epic: a.ref, why: "B first" });
    const read = async () => JSON.parse(await tool(await productTools(product.id, pm.id), "read_roadmap")!.run({} as never));
    const before = await read();
    expect(before.rows.map((r: { epic: string; place: number; lastMoved: { by: string; why?: string } }) => [r.epic, r.place, r.lastMoved.by, r.lastMoved.why])).toEqual([
      [b.ref, 1, "you", undefined],
      [a.ref, 2, "you", "B first"],
    ]);
    // Landing ahead of a row the user put there moves theirs back: Since you last answered names it.
    const c = (await epicWith("C")).epic;
    await placeRow(BY_PLATFORM, product.id, `epic:${c.id}`, "front");
    const ahead = await run({ epic: b.ref, before: c.ref, why: "B is this demo's" });
    expect(ahead.alsoMovedBack).toEqual([`${c.ref} C`]);
    const moved = (await productManagerActivity(product.id, null)).movedBack.map((m) => [m.epicId, m.why]);
    expect(moved).toContainEqual([c.id, "B is this demo's"]);
    // A person drags it back up: their move replaces the why.
    await placeRow(BY_PLATFORM, product.id, `epic:${a.id}`, "front");
    const after = await read();
    expect(after.rows[0]).toMatchObject({ epic: a.ref, lastMoved: { by: "user" } });
    expect(after.rows[0].lastMoved.why).toBeUndefined();
  });
});

/*
 * AFK-375: `set_acceptance` writes what done looks like on one of this
 * product's own todos or epics — the product manager's contract with
 * implementers. Gated exactly as `place_epic` is.
 */
describe("set_acceptance", () => {
  function setTool(tools: HarnessTool[]) {
    return tool(tools, "set_acceptance");
  }

  it("is absent from a Do's surface, and from a product manager's on a role-off product", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    expect(setTool(await productTools(product.id, "some-session-id"))).toBeUndefined();
    expect(setTool(await productTools(product.id, pm.id))).toBeUndefined();
  });

  it("writes a todo's acceptance criteria", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const tools = await productTools(product.id, pm.id);

    const result = JSON.parse(
      await setTool(tools)!.run({ on: todo.ref, text: "1. Tapping Save shows a receipt\nJourney: a server taps Save on the till on stg and sees the receipt" } as never),
    );
    expect(result.ref).toBe(todo.ref);
    expect(result.acceptance).toBe("1. Tapping Save shows a receipt\nJourney: a server taps Save on the till on stg and sees the receipt");
    expect((await getTodo(todo.ref))?.acceptance).toBe("1. Tapping Save shows a receipt\nJourney: a server taps Save on the till on stg and sees the receipt");
  });

  it("writes an epic's acceptance criteria", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const epic = await createEpic({ productId: product.id, title: "A group" });
    const tools = await productTools(product.id, pm.id);

    const result = JSON.parse(
      await setTool(tools)!.run({ on: epic.ref, text: "1. Every member prints a receipt\nNo journey: a build change, shown by the receipt it enables" } as never),
    );
    expect(result.ref).toBe(epic.ref);
    expect(result.acceptance).toBe("1. Every member prints a receipt\nNo journey: a build change, shown by the receipt it enables");
    expect((await getEpic(epic.ref))?.acceptance).toBe("1. Every member prints a receipt\nNo journey: a build change, shown by the receipt it enables");
  });

  it("clears with empty text, and refuses a ref from another product or no ref at all", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const tools = await productTools(product.id, pm.id);
    await setTool(tools)!.run({ on: todo.ref, text: "1. something\nJourney: someone sees it" } as never);

    const cleared = JSON.parse(await setTool(tools)!.run({ on: todo.ref, text: "  " } as never));
    expect(cleared.acceptance).toBeNull();

    const foreign = await createProduct(`Foreign ${Math.random().toString(36).slice(2)}`);
    const elsewhere = await createTodo(foreign.id, "not this product's", BY_HUMAN);
    const x = "1. x\nJourney: y";
    await expect(async () => setTool(tools)!.run({ on: elsewhere.ref, text: x } as never)).rejects.toThrow(/no todo/);
    await expect(async () => setTool(tools)!.run({ on: "AFK-does-not-exist", text: x } as never)).rejects.toThrow(
      /no todo or epic/,
    );
  });

  /* AFK-414: what cannot be demoed is not accepted, so criteria that name no
     journey — and do not say why there is none — are refused, naming both
     forms, and nothing is written. */
  it("refuses criteria that name no journey, and writes nothing", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const tools = await productTools(product.id, pm.id);

    const bundled = "Done when: Save shows a receipt, the drawer opens, and the total is right";
    await expect(async () => setTool(tools)!.run({ on: todo.ref, text: bundled } as never)).rejects.toThrow(
      /`Journey:[^]*`No journey:/,
    );
    // A journey mentioned in passing is not a journey line.
    const inPassing = "1. The journey from till to kitchen is faster";
    await expect(async () => setTool(tools)!.run({ on: todo.ref, text: inPassing } as never)).rejects.toThrow(
      /Journey:/,
    );
    // An empty marker says nothing.
    await expect(async () => setTool(tools)!.run({ on: todo.ref, text: "1. x\nJourney:" } as never)).rejects.toThrow(
      /Journey:/,
    );
    expect((await getTodo(todo.ref))?.acceptance).toBeNull();

    const why = "1. The bundle builds on CI\nno journey: a build change, shown by the release it enables";
    const ok = JSON.parse(await setTool(tools)!.run({ on: todo.ref, text: why } as never));
    expect(ok.acceptance).toBe(why);

    // AFK-537: a static change names its still instead, which is enough.
    await expect(async () => setTool(tools)!.run({ on: todo.ref, text: bundled } as never)).rejects.toThrow(/`Still:/);
    const still = "1. The empty list says so\nStill: Backlog, with no todos\nSetup: demo-setup empty";
    const shown = JSON.parse(await setTool(tools)!.run({ on: todo.ref, text: still } as never));
    expect(shown.acceptance).toBe(still);
  });

  /* AFK-580: one todo's criteria named another's prd journey with no need on
     it, so it was readied as startable and then rested on that todo. Criteria
     naming an open todo the holder does not need are refused, naming both
     moves; a closed todo, a need, an epic and the todo itself pass. */
  it("refuses criteria naming an open todo the todo does not need, and writes nothing", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const other = await createTodo(product.id, "the prd cut-over", BY_HUMAN);
    const tools = await productTools(product.id, pm.id);

    const naming = `1. Receipts print\nJourney: at the first sitting after ${other.ref}, on prd, a server sees the receipt`;
    await expect(async () => setTool(tools)!.run({ on: todo.ref, text: naming } as never)).rejects.toThrow(
      new RegExp(`put that journey on ${other.ref}'s criteria, or make ${other.ref} a need`),
    );
    expect((await getTodo(todo.ref))?.acceptance).toBeNull();

    // Lower case is the same ref.
    await expect(async () =>
      setTool(tools)!.run({ on: todo.ref, text: naming.replace(other.ref, other.ref.toLowerCase()) } as never),
    ).rejects.toThrow(/a need/);

    // Naming itself is no wait on anything.
    const self = `1. ${todo.ref} prints\nJourney: a server sees the receipt`;
    expect(JSON.parse(await setTool(tools)!.run({ on: todo.ref, text: self } as never)).acceptance).toBe(self);

    // A need passes.
    await addTodoNeed(BY_PLATFORM, todo.id, other.id);
    expect(JSON.parse(await setTool(tools)!.run({ on: todo.ref, text: naming } as never)).acceptance).toBe(naming);
  });

  it("passes a closed todo and an epic's ref", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const closed = await createTodo(product.id, "already landed", BY_HUMAN);
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    const epic = await createEpic({ productId: product.id, title: "A group" });
    const tools = await productTools(product.id, pm.id);

    const text = `1. Builds on ${closed.ref}, as ${epic.ref} plans\nJourney: a server sees the receipt`;
    expect(JSON.parse(await setTool(tools)!.run({ on: todo.ref, text } as never)).acceptance).toBe(text);
  });

  it("checks an epic's criteria against each open member with none of its own", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const epic = await createEpic({ productId: product.id, title: "A group" });
    const covered = await createTodo(product.id, "covered by the epic's", BY_HUMAN);
    const ownCriteria = await createTodo(product.id, "has its own", BY_HUMAN);
    const outside = await createTodo(product.id, "outside the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, covered.id, epic.id);
    await setTodoEpic(BY_PLATFORM, ownCriteria.id, epic.id);
    await setTodoAcceptance(BY_PLATFORM, ownCriteria.id, "1. its own\nJourney: someone sees it");
    const tools = await productTools(product.id, pm.id);

    const text = `1. Once ${outside.ref} is live, every member prints\nJourney: a server sees the receipt`;
    await expect(async () => setTool(tools)!.run({ on: epic.ref, text } as never)).rejects.toThrow(
      new RegExp(`not something ${covered.ref} needs`),
    );
    expect((await getEpic(epic.ref))?.acceptance).toBeNull();

    // The covered member needing it is enough: the one with its own is not held to the epic's.
    await addTodoNeed(BY_PLATFORM, covered.id, outside.id);
    expect(JSON.parse(await setTool(tools)!.run({ on: epic.ref, text } as never)).acceptance).toBe(text);

    // An epic with no member to hold its criteria refuses nothing.
    const empty = await createEpic({ productId: product.id, title: "Empty" });
    expect(JSON.parse(await setTool(tools)!.run({ on: empty.ref, text } as never)).acceptance).toBe(text);
  });
});

/*
 * AFK-991: tools a product declares, on the user's card, and every call of
 * one judged in code and recorded. kubectl is a stand-in script that prints
 * what it was asked and exits as its last argument says.
 */
describe("declared tools", () => {
  const STAND_IN = path.join(mkdtempSync(path.join(tmpdir(), "afk-kubectl-")), "kubectl");
  writeFileSync(STAND_IN, '#!/bin/sh\necho "kubectl $*"\nfor a; do last="$a"; done\ncase "$last" in fail) exit 3;; esac\nexit 0\n', { mode: 0o755 });

  const target = (namespace: string) => ({
    kind: "kubernetes" as const,
    pointer: { repo: "app", branch: namespace },
    sync: { by: "afk" as const, context: "colima", namespace, credential: null },
    registry: null,
    config: null,
    migrations: null,
    health: null,
  });
  const CLOSE_VENUE = {
    description: "Closes a venue for the day",
    workload: "deployment/back-office",
    container: null,
    command: ["close-venue", "--venue", "{venue}", "{commit}"],
    args: {
      venue: { type: "string", description: "The venue's slug", required: true, ask: false, pattern: "[a-z0-9-]+", values: null, flag: null },
      commit: { type: "boolean", description: "Actually close it", required: false, ask: true, pattern: null, values: null, flag: null },
    },
    steps: [
      { step: "stg", context: null, namespace: null, credential: null, jobs: ["do", "ops_manager"] },
      { step: "prd", context: null, namespace: null, credential: null, jobs: ["ops_manager"] },
    ],
  } satisfies DeclaredToolSpec;

  async function setup(policy = "```ops-schedule\ndeliver: stg by do, ops_manager\ndeliver: prd by ops_manager, ask\n```") {
    process.env.AFK_KUBECTL = STAND_IN;
    const product = await createProduct(`Tools ${Math.random().toString(36).slice(2)}`);
    await createProductRepo(product.id, "app");
    await putDeliveryTarget(product.id, "stg", target("p-stg"));
    await putDeliveryTarget(product.id, "prd", target("p-prd"));
    await setProductRole(product.id, "ops_manager", true);
    const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", policy);
    await setDocAccepted(doc.id, true);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const todo = await createTodo(product.id, "Close a venue", BY_HUMAN);
    const doSession = await createSession("todo", todo.id, "Do", "do");
    const surfaceFor = async (sessionId: string, approve?: ReturnType<typeof vi.fn>) =>
      await productTools(product.id, sessionId, undefined, { approveTool: approve as never });
    const run = async (tools: HarnessTool[], name: string, args: object) => JSON.parse((await tool(tools, name)!.run(args as never)) as string);
    return { product, doc, ops, doSession, surfaceFor, run };
  }

  it("parks a declaration on the card word for word, and writes it only on a yes", async () => {
    const { product, doSession, surfaceFor, run } = await setup();
    const approve = vi.fn(async () => ({ approved: false, reason: "not yet" }));
    expect(await run(await surfaceFor(doSession.id, approve), "set_tool", { name: "close-venue", spec: CLOSE_VENUE })).toMatchObject({
      approved: false,
      reason: "not yet",
    });
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "declaration",
        action: "declare",
        name: "close-venue",
        current: null,
        spec: CLOSE_VENUE,
        was: null,
        proposed: expect.arrayContaining([
          "on stg: colima/p-stg, as afk's own access to colima, not scoped; callable by do, ops_manager",
          "  commit (boolean; ASK: a call that supplies it waits on your yes): Actually close it",
        ]),
      }),
    );
    expect(await getDeclaredTool(product.id, "close-venue")).toBeNull();
    approve.mockResolvedValueOnce({ approved: true } as never);
    await run(await surfaceFor(doSession.id, approve), "set_tool", { name: "close-venue", spec: CLOSE_VENUE });
    expect(await getDeclaredTool(product.id, "close-venue")).toMatchObject({ spec: CLOSE_VENUE });
    await expect(tool(await surfaceFor(doSession.id), "set_tool")!.run({ name: "x", spec: CLOSE_VENUE } as never)).rejects.toThrow(/no card to raise/);
  });

  it("lets an Accepted declaration through after a step's target moves, but not after the tool's row does (AFK-2704)", async () => {
    const { product, doSession, surfaceFor, run } = await setup();
    const { matchStoredCards } = await import("./card-match");
    const SLOT = "mcp__harness__declared_tool";
    const spec = { ...CLOSE_VENUE, steps: [{ ...CLOSE_VENUE.steps[0], credential: "/tmp/kubeconfig" }] };
    const proposals: Record<string, unknown>[] = [];
    const approve = vi.fn(async (p: Record<string, unknown>) => (proposals.push(p), { approved: false, stored: '{"stored":true}' }));
    const draw = async () => (await run(await surfaceFor(doSession.id, approve), "set_tool", { name: "close-venue", spec }), proposals.at(-1)!);
    await putDeclaredTool(product.id, "close-venue", CLOSE_VENUE);
    const accepted = [{ id: "a", card: { tool: SLOT, proposal: await draw() } }];
    // The step's target is rewritten, as a set_target card of its own would: it names the credential the tool names, in another namespace, so the card's lines move.
    await putDeliveryTarget(product.id, "stg", { ...target("p-stg-2"), sync: { by: "afk", context: "colima", namespace: "p-stg-2", credential: "/tmp/kubeconfig" } });
    const identical = await draw();
    expect(identical.proposed).not.toEqual(accepted[0].card.proposal.proposed);
    expect(matchStoredCards(accepted, SLOT, identical)).toEqual({ same: accepted[0], void: [] });
    // The tool's row moving is still a move.
    await putDeclaredTool(product.id, "close-venue", { ...CLOSE_VENUE, description: "Closes a venue for the week" });
    expect(matchStoredCards(accepted, SLOT, await draw())).toEqual({ same: undefined, void: accepted });
  });

  it.each([
    ["a Do on a step only the ops manager may deliver to", { steps: [{ ...CLOSE_VENUE.steps[1], jobs: ["do", "ops_manager"] }] }, /only the ops manager may call a tool there/],
    ["a job that is no session job", { steps: [{ ...CLOSE_VENUE.steps[0], jobs: ["intern"] }] }, /intern is no session job/],
    ["a step that is no target", { steps: [{ ...CLOSE_VENUE.steps[0], step: "dev" }] }, /dev is no delivery target/],
    ["an argument the command never puts in", { command: ["close-venue", "{venue}"] }, /commit is an argument the command never puts in/],
    ["a placeholder that is no argument", { command: ["close-venue", "{venue}", "{commit}", "{when}"] }, /names \{when\}, which is no argument/],
    ["an argument both required and ask", { args: { ...CLOSE_VENUE.args, commit: { ...CLOSE_VENUE.args.commit, required: true } } }, /both required and ask/],
  ])("refuses a declaration with %s", async (_, change, refusal) => {
    const { doSession, surfaceFor } = await setup();
    const approve = vi.fn();
    await expect(tool(await surfaceFor(doSession.id, approve), "set_tool")!.run({ name: "close-venue", spec: { ...CLOSE_VENUE, ...change } } as never)).rejects.toThrow(refusal);
    expect(approve).not.toHaveBeenCalled();
  });

  it("lets afk itself call a tool beside the ops manager on a staging place only the ops manager may deliver to, for a soak's restarts, and nowhere else (AFK-5515)", async () => {
    const { product, doSession, surfaceFor, run } = await setup("```ops-schedule\ndeliver: stg by ops_manager\ndeliver: prd by ops_manager, ask\n```");
    await putDeliveryTarget(product.id, "stg", { ...target("p-stg"), place: { installation: "Acme's staging", rung: "staging", group: "acme", url: "https://stg.example.test" } } as never);
    const spec = { ...CLOSE_VENUE, steps: [{ ...CLOSE_VENUE.steps[0], jobs: ["ops_manager", "afk"] }, CLOSE_VENUE.steps[1]] };
    const approve = vi.fn(async () => ({ approved: true }) as never);
    await run(await surfaceFor(doSession.id, approve), "set_tool", { name: "close-venue", spec });
    expect(await getDeclaredTool(product.id, "close-venue")).toMatchObject({ spec });
    const { callTool } = await import("./declared-tools");
    const byAfk = await callTool(product, { tool: "close-venue", step: "stg", args: { venue: "the-shed" } }, { sessionId: null, job: "afk" }, undefined);
    expect(byAfk).toMatchObject({ state: "ok", call: { sessionId: null, job: "afk" } });
    // A Do still can't, and afk can't where the step doesn't list it.
    expect(await callTool(product, { tool: "close-venue", step: "stg", args: { venue: "the-shed" } }, { sessionId: doSession.id, job: "do" }, undefined)).toMatchObject({ state: "refused" });
    expect(await callTool(product, { tool: "close-venue", step: "prd", args: { venue: "the-shed" } }, { sessionId: null, job: "afk" }, undefined)).toMatchObject({ state: "refused" });
    // No declaration lists afk on a place that isn't staging, prd included.
    const onPrd = { ...CLOSE_VENUE, steps: [spec.steps[0], { ...CLOSE_VENUE.steps[1], jobs: ["ops_manager", "afk"] }] };
    await expect(tool(await surfaceFor(doSession.id, vi.fn()), "set_tool")!.run({ name: "close-venue", spec: onPrd } as never)).rejects.toThrow(
      /afk calls a tool only to restart a staging place for a soak's line, and prd isn't a staging place/,
    );
  });

  it("refuses an unscoped step where the step's own target names a credential", async () => {
    const { product, doSession, surfaceFor } = await setup();
    await putDeliveryTarget(product.id, "stg", { ...target("p-stg"), sync: { by: "afk", context: "colima", namespace: "p-stg", credential: "/tmp/kubeconfig" } });
    await expect(tool(await surfaceFor(doSession.id, vi.fn()), "set_tool")!.run({ name: "close-venue", spec: CLOSE_VENUE } as never)).rejects.toThrow(
      /names a scoped one too/,
    );
  });

  it("runs a plain call in the step's workload with no card, and records it", async () => {
    const { product, doSession, surfaceFor, run } = await setup();
    await putDeclaredTool(product.id, "close-venue", CLOSE_VENUE);
    const approve = vi.fn();
    const out = await run(await surfaceFor(doSession.id, approve), "call_tool", { tool: "close-venue", step: "stg", args: { venue: "the-shed" } });
    expect(approve).not.toHaveBeenCalled();
    expect(out).toMatchObject({ state: "ok", exit_code: 0, command: ["close-venue", "--venue", "the-shed"], job: "do" });
    expect(out.output).toBe("kubectl --context colima exec -n p-stg deployment/back-office -- close-venue --venue the-shed");
    expect(await listToolCalls(product.id)).toMatchObject([{ state: "ok", sessionId: doSession.id, args: { venue: "the-shed" } }]);
    expect(await run(await surfaceFor(doSession.id), "call_tool", { call: out.call })).toMatchObject({ state: "ok" });
  });

  it("asks the user each time an ask argument is used, and runs on a yes", async () => {
    const { product, doSession, surfaceFor, run } = await setup();
    await putDeclaredTool(product.id, "close-venue", CLOSE_VENUE);
    const approve = vi.fn(async () => ({ approved: false, reason: "not on a Friday" }));
    const call = { tool: "close-venue", step: "stg", args: { venue: "the-shed", commit: true } };
    expect(await run(await surfaceFor(doSession.id, approve), "call_tool", call)).toMatchObject({ state: "declined", reason: "not on a Friday" });
    expect(approve).toHaveBeenCalledWith({
      kind: "call",
      product: product.name,
      tool: "close-venue",
      step: "stg",
      args: { venue: "the-shed", commit: true },
      asks: ["commit"],
      lines: [
        "close-venue on stg: colima/p-stg, deployment/back-office",
        "runs: close-venue --venue the-shed --commit",
        "as afk's own access to colima, not scoped",
      ],
    });
    approve.mockResolvedValueOnce({ approved: true } as never);
    expect(await run(await surfaceFor(doSession.id, approve), "call_tool", call)).toMatchObject({ state: "ok", command: ["close-venue", "--venue", "the-shed", "--commit"] });
    // Stored for a user not in the turn: nothing runs, and the record says it waits.
    approve.mockResolvedValueOnce({ approved: false, stored: '{"stored":true}' } as never);
    expect((await tool(await surfaceFor(doSession.id, approve), "call_tool")!.run(call as never)) as string).toBe('{"stored":true}');
    expect((await listToolCalls(product.id)).map((c) => c.state)).toEqual(["stored", "ok", "declined"]);
    expect((await toolsView(product.id)).calls[0]).toMatchObject({ state: "stored", answered: false, who: expect.stringMatching(/ · Do$/) });
    // Its card answered, the session makes the identical call again: the stored row reads as answered.
    approve.mockResolvedValueOnce({ approved: true } as never);
    await run(await surfaceFor(doSession.id, approve), "call_tool", call);
    expect((await toolsView(product.id)).calls.map((c) => [c.state, c.answered])).toEqual([["ok", false], ["stored", true], ["ok", false], ["declined", false]]);
  });

  it("refuses, and records, a call from a job the step doesn't allow, on a step it doesn't target, or with bad arguments", async () => {
    const { product, ops, doSession, surfaceFor, run } = await setup();
    await putDeclaredTool(product.id, "close-venue", CLOSE_VENUE);
    const asDo = await surfaceFor(doSession.id, vi.fn());
    expect(await run(asDo, "call_tool", { tool: "close-venue", step: "prd", args: { venue: "x" } })).toMatchObject({
      state: "refused",
      reason: expect.stringMatching(/callable by ops_manager, and this session is do/),
    });
    expect(await run(asDo, "call_tool", { tool: "close-venue", step: "dev", args: { venue: "x" } })).toMatchObject({ state: "refused", reason: expect.stringMatching(/not declared on the step dev/) });
    expect(await run(asDo, "call_tool", { tool: "close-venue", step: "stg", args: { venue: "x; rm -rf /" } })).toMatchObject({ state: "refused", reason: expect.stringMatching(/venue must match/) });
    expect(await run(asDo, "call_tool", { tool: "close-venue", step: "stg", args: {} })).toMatchObject({ state: "refused", reason: expect.stringMatching(/venue is required/) });
    expect(await run(asDo, "call_tool", { tool: "nope", step: "stg" })).toMatchObject({ state: "refused", reason: expect.stringMatching(/declares no tool nope/) });
    expect(await run(await surfaceFor(ops.id), "call_tool", { tool: "close-venue", step: "prd", args: { venue: "x" } })).toMatchObject({ state: "ok" });
    expect((await listToolCalls(product.id, { limit: 10 })).map((c) => c.state)).toEqual(["ok", "refused", "refused", "refused", "refused", "refused"]);
  });

  it("holds prd to the ops manager at the call where the policy has narrowed since the declaration", async () => {
    const { product, doc, doSession, surfaceFor, run } = await setup();
    await putDeclaredTool(product.id, "close-venue", { ...CLOSE_VENUE, steps: [{ ...CLOSE_VENUE.steps[0] }] });
    expect(await run(await surfaceFor(doSession.id), "call_tool", { tool: "close-venue", step: "stg", args: { venue: "x" } })).toMatchObject({ state: "ok" });
    await updateDoc(doc.id, { content: "```ops-schedule\ndeliver: stg by ops_manager\n```" });
    await setDocAccepted(doc.id, true);
    expect(await run(await surfaceFor(doSession.id), "call_tool", { tool: "close-venue", step: "stg", args: { venue: "x" } })).toMatchObject({
      state: "refused",
    });
  });

  it("reports a failed exec with its exit code and tail", async () => {
    const { product, ops, surfaceFor, run } = await setup();
    await putDeclaredTool(product.id, "backup", { ...CLOSE_VENUE, command: ["backup", "fail"], args: {}, steps: [CLOSE_VENUE.steps[1]] });
    expect(await run(await surfaceFor(ops.id), "call_tool", { tool: "backup", step: "prd" })).toMatchObject({ state: "failed", exit_code: 3 });
  });

  it("removes one on the card, keeping its calls", async () => {
    const { product, ops, surfaceFor, run } = await setup();
    await putDeclaredTool(product.id, "close-venue", CLOSE_VENUE);
    await run(await surfaceFor(ops.id), "call_tool", { tool: "close-venue", step: "stg", args: { venue: "x" } });
    const approve = vi.fn(async () => ({ approved: true }));
    expect(await run(await surfaceFor(ops.id, approve), "remove_tool", { name: "close-venue" })).toEqual({ approved: true, removed: "close-venue" });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ kind: "declaration", action: "remove", proposed: null }));
    expect(await getDeclaredTool(product.id, "close-venue")).toBeNull();
    expect(await listToolCalls(product.id)).toHaveLength(1);
    expect((await run(await surfaceFor(ops.id), "list_tools", {})).tools).toEqual([]);
  });
});

/* AFK-2873: a browser error's sample can carry what a page showed any
   client's people on a hub, so read_browser_errors is served to afk's own ops
   manager and tech lead, and to no role on any other product. */
describe("read_browser_errors", () => {
  const was = process.env.AFK_HISTORY_PLATFORM;
  afterEach(() => {
    if (was === undefined) delete process.env.AFK_HISTORY_PLATFORM;
    else process.env.AFK_HISTORY_PLATFORM = was;
  });

  async function rolesOn(name: string) {
    const product = await createProduct(`${name} ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    await setProductRole(product.id, "tech_lead", true);
    await setProductRole(product.id, "ux_manager", true);
    return product;
  }
  const served = async (productId: string, job: "ops_manager" | "tech_lead" | "ux_manager") => {
    const session = await createSession("product", productId, job, job);
    return !!tool(await productTools(productId, session.id), "read_browser_errors");
  };

  it("is served to afk's ops manager and tech lead, and to no other seat on afk", async () => {
    const afk = await rolesOn("Platform");
    process.env.AFK_HISTORY_PLATFORM = afk.slug;
    expect(await served(afk.id, "ops_manager")).toBe(true);
    expect(await served(afk.id, "tech_lead")).toBe(true);
    expect(await served(afk.id, "ux_manager")).toBe(false);
    expect(tool(await productTools(afk.id, "some-session-id"), "read_browser_errors")).toBeUndefined();
  });

  it("is never served to an ops manager or tech lead on another product", async () => {
    const afk = await rolesOn("Platform");
    const shop = await rolesOn("Shop");
    process.env.AFK_HISTORY_PLATFORM = afk.slug;
    expect(await served(shop.id, "ops_manager")).toBe(false);
    expect(await served(shop.id, "tech_lead")).toBe(false);
  });

  it("returns an install's counts, its top groups with samples, and its reading", async () => {
    const afk = await rolesOn("Platform");
    process.env.AFK_HISTORY_PLATFORM = afk.slug;
    const session = await createSession("product", afk.id, "ops_manager", "ops_manager");
    const build = `rbe${Math.random().toString(16).slice(2, 10)}`;
    const entry = { name: "TypeError", message: "x is undefined", stack: "TypeError: x\n    at P (/a.js:1:1)", digest: null, route: "/todos", build, serverBuild: build, viewport: "phone" as const, hidden: false };
    await recordBrowserError({ ...entry, kind: "page", automated: false });
    await recordBrowserError({ ...entry, kind: "page", automated: false });
    await recordBrowserError({ ...entry, kind: "window", automated: true });
    await noteBrowserFlag({ version: build, breaks: 2, views: 100, target: 0.001 }, "2026-11-03T10:00:00.000Z");
    const read = tool(await productTools(afk.id, session.id), "read_browser_errors")!;
    const out = JSON.parse(await read.run({ install: build } as never));
    expect(out.install).toBe(build);
    expect(out.counts).toEqual([
      { kind: "page", route: "/todos", automated: false, count: 2, groups: 1 },
      { kind: "window", route: "/todos", automated: true, count: 1, groups: 1 },
    ]);
    expect(out.groups).toEqual([expect.objectContaining({ kind: "page", count: 2, sampleMessage: "x is undefined", sampleViewport: "phone" }), expect.objectContaining({ kind: "window", count: 1 })]);
    expect(out.reading).toEqual(expect.objectContaining({ version: build, breaks: 2, views: 100 }));
  });
});

/*
 * AFK-10210: where the product manager is on, it groups and places what an
 * exploration files, so the exploration is served neither place_item nor
 * create_epic there, and create_epic refuses every exploration an epic homed
 * on such a product.
 */
describe("an exploration where the product manager is on", () => {
  const names = (tools: HarnessTool[]) => new Set(tools.map((t) => t.name));

  it("is served neither place_item, read_plan nor create_epic, as it is where the role is off", async () => {
    const off = await createProduct(`Off ${Math.random().toString(36).slice(2)}`);
    const on = await createProduct(`On ${Math.random().toString(36).slice(2)}`);
    await setProductRole(on.id, "product_manager", true);
    const offTools = names(await productTools(off.id, (await createSession("product", off.id, "Explore")).id));
    const onTools = names(await productTools(on.id, (await createSession("product", on.id, "Explore")).id));
    for (const t of ["place_item", "read_plan", "create_epic", "set_acceptance"]) expect(offTools.has(t)).toBe(true);
    for (const t of ["place_item", "read_plan", "create_epic", "set_acceptance"]) expect(onTools.has(t)).toBe(false);
    expect(onTools.has("update_epic")).toBe(true);
    // The product manager keeps its own.
    const pm = await createSession("product", on.id, "PM wake", "product_manager");
    expect(names(await productTools(on.id, pm.id)).has("create_epic")).toBe(true);
  });

  it("refuses an exploration elsewhere an epic homed there, and lets the product manager make one", async () => {
    const off = await createProduct(`Off ${Math.random().toString(36).slice(2)}`);
    const on = await createProduct(`On ${Math.random().toString(36).slice(2)}`);
    await setProductRole(on.id, "product_manager", true);
    const explorer = await createSession("product", off.id, "Explore");
    const make = tool(await productTools(off.id, explorer.id), "create_epic")!;
    await expect(make.run({ title: "Grouped", product_id: on.id } as never)).rejects.toThrow(/product manager is on, so it groups what you file there/);
    expect(JSON.parse(await make.run({ title: "Ours" } as never)).ref).toBeTruthy();
    const pm = await createSession("product", on.id, "PM wake", "product_manager");
    expect(JSON.parse(await tool(await productTools(on.id, pm.id), "create_epic")!.run({ title: "Theirs" } as never)).ref).toBeTruthy();
  });
});
