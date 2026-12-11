// AFK-13842: a question goes to the person it names, live while they are in
// the turn and otherwise to their Inbox; one naming nobody goes live while
// anyone is in the turn, any of whom may answer it. The owner always may.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { askQuestionsHook, storeHooks } from "@/lib/session-hooks";
import { storedCardsForSession } from "@/lib/deferred-questions";
import { createProduct } from "@/lib/store/bound/products";
import { createSession, setSessionCliId, setSessionOwner } from "@/lib/store/bound/sessions";
import { grantRole } from "@/lib/store/bound/roles";
import { signInOnHub } from "@/lib/hub-sign-in";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import type { Actor } from "@/lib/domain/jobs";
import type { AskQuestionSpec } from "@/lib/question-types";
import { POST as answerLive } from "@/app/api/sessions/[id]/answer/route";
import { ScriptedCli, testSpec, until, payloads, running, askStoring, streamOn } from "./session-manager-testing";
import { ROUTE_PARK_MS } from "@/lib/session-cards";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const person = async (subject: string, name: string): Promise<Actor> => {
  const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
  return { id: p.id, name: p.name };
};

const QUESTION: AskQuestionSpec = {
  question: "Keep the old export, or drop it?",
  header: "Old export",
  options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }],
};
const NEXT: AskQuestionSpec = { question: "Drop it today?", options: [{ label: "Today", recommended: true }, { label: "Later" }] };

/** A hub product Sam owns an exploration on, Jo and Bo its Members, the exploration live mid-turn. */
async function anExploration() {
  const product = await createProduct(`Named ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
  const [ada, sam, jo, bo] = [await person("ada", "Ada Okafor"), await person(`sam-${Math.random()}`, "Sam Okafor"), await person(`jo-${Math.random()}`, "Jo Bell"), await person(`bo-${Math.random()}`, "Bo Lind")];
  const scope = { kind: "product" as const, id: product.id };
  for (const p of [sam, jo, bo]) await grantRole({ personId: p.id, scope, role: "member", by: ada });
  const row = await createSession("product", product.id, "Old exports");
  await setSessionCliId(row.id, `cli-${row.id}`);
  const cli = new ScriptedCli();
  const session = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, product.id) }), { query: cli.fn });
  live.set(row.id, session);
  // A hub starts sessions only in a cell: this one starts as a local runner, and the hub's people answer it.
  vi.stubEnv("AFK_HUB", "");
  await running(cli, session);
  vi.stubEnv("AFK_HUB", "1");
  // Owned once started, since the scripted account serves nobody's own subscription (AFK-1053).
  await setSessionOwner(row.id, sam);
  session.ownerId = sam.id;
  return { row, session, sam, jo, bo };
}

const press = (sessionId: string, who: Actor, question: string, label: string) =>
  answerLive(
    new Request(`http://x/api/sessions/${sessionId}/answer`, {
      method: "POST",
      body: JSON.stringify({ question, labels: [label] }),
      headers: { "x-afk-person": `person:${who.id}` },
    }),
    { params: Promise.resolve({ id: sessionId }) },
  );

describe("a question naming nobody, asked while someone else is in the turn (AFK-13842)", () => {
  it("goes live, says who is in the turn, and takes their answer without making them the owner", async () => {
    const { row, session, sam, jo, bo } = await anExploration();
    session.markUserPresent(jo.id);
    const call = session.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(await storedCardsForSession(row.id)).toEqual([]);
    expect((await payloads(row.id, "grill")).at(-1)).toMatchObject({ current: { question: QUESTION.question }, inTurn: [jo.id] });
    // Bo isn't in the turn, so he is refused, told who may.
    const refused = await press(row.id, bo, QUESTION.question, "Keep it");
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe(`Only Sam Okafor, who owns ${row.ref ?? "this work"}, or someone in its turn, can answer it.`);
    expect((await press(row.id, jo, QUESTION.question, "Keep it")).status).toBe(200);
    expect(JSON.parse(await call).answers).toMatchObject([{ question: QUESTION.question, answer: "Keep it" }]);
    expect((await payloads(row.id, "question_answered")).at(-1)).toMatchObject({ by: { id: jo.id, name: "Jo Bell" } });
    expect(session.ownerId).toBe(sam.id);
  });

  it("keeps a live answerer in the turn by their id, so the next question stays live for them (AFK-13834)", async () => {
    const { row, session, jo } = await anExploration();
    session.markUserPresent(jo.id);
    const first = session.askQuestions({ questions: [QUESTION], remaining_estimate: 1 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect((await press(row.id, jo, QUESTION.question, "Keep it")).status).toBe(200);
    await first;
    expect(session.presence.inTurn(jo.id)).toBe(true);
    expect(session.presence.turnPeople).toEqual([jo.id]);
  });

  it("sends the queue again with whoever joins the turn while it is on screen", async () => {
    const { row, session, jo, bo } = await anExploration();
    session.markUserPresent(jo.id);
    void session.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    session.markUserPresent(bo.id);
    expect(await until(async () => JSON.stringify((await payloads(row.id, "grill")).at(-1)?.inTurn) === JSON.stringify([bo.id, jo.id].sort()))).toBe(true);
  });

  it("is stored for its owner where nobody is in the turn", async () => {
    const { row, session } = await anExploration();
    expect(JSON.parse(await askStoring(session, { questions: [QUESTION], remaining_estimate: 0 })).deferred).toEqual([QUESTION.question]);
    expect(await storedCardsForSession(row.id)).toMatchObject([{ question: QUESTION.question, toPerson: null }]);
  });
});

describe("a question naming its person (AFK-13842)", () => {
  it("is stored for them, named, while only someone else is in the turn", async () => {
    const { row, session, jo, bo } = await anExploration();
    session.markUserPresent(jo.id);
    const input = { questions: [{ ...QUESTION, to: "Bo Lind" }, { ...NEXT, to: "Bo Lind" }], remaining_estimate: 0 };
    expect(JSON.parse(await askQuestionsHook(row.id)(input)).notStoredYet, "handed back to check first").toBeDefined();
    expect(JSON.parse(await askQuestionsHook(row.id)(input)).deferred).toEqual([QUESTION.question, NEXT.question]);
    // The chain's head shows until it is answered (AFK-1581), naming Bo.
    expect(await storedCardsForSession(row.id)).toMatchObject([{ question: QUESTION.question, toPerson: bo }]);
  });

  it("goes live while they are in the turn, carrying them on the card, and takes their answer", async () => {
    const { row, session, sam, bo, jo } = await anExploration();
    session.markUserPresent(bo.id);
    session.markUserPresent(jo.id);
    const call = askQuestionsHook(row.id)({ questions: [{ ...QUESTION, to: "bo lind" }], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect((await payloads(row.id, "grill")).at(-1)).toMatchObject({ current: { toPerson: bo }, inTurn: [bo.id, jo.id].sort() });
    // Jo is in the turn, but it asks Bo.
    const refused = await press(row.id, jo, QUESTION.question, "Keep it");
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toMatch(/^Only Bo Lind, whom it asks, or Sam Okafor, who owns .+, can answer it\.$/);
    expect((await press(row.id, bo, QUESTION.question, "Drop it")).status).toBe(200);
    expect(JSON.parse(await call).answers).toMatchObject([{ answer: "Drop it" }]);
    expect(session.ownerId).toBe(sam.id);
  });

  it("takes its owner's answer, whoever it names", async () => {
    const { row, session, sam, bo } = await anExploration();
    session.markUserPresent(bo.id);
    const call = askQuestionsHook(row.id)({ questions: [{ ...QUESTION, to: "Bo Lind" }], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect((await press(row.id, sam, QUESTION.question, "Keep it")).status).toBe(200);
    expect(JSON.parse(await call).answers).toMatchObject([{ answer: "Keep it" }]);
  });

  it("stays on screen while its person or its owner watches, and is stored once only someone else does", async () => {
    const { row, session, sam, bo, jo } = await anExploration();
    session.markUserPresent(bo.id);
    const call = askQuestionsHook(row.id)({ questions: [{ ...QUESTION, to: "Bo Lind" }], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    const past = () => Date.now() + ROUTE_PARK_MS;
    for (const watcher of [bo, sam]) {
      const close = await streamOn(row.id, { personId: watcher.id });
      expect(await session.storeCardAway(past())).toBe(false);
      await close();
    }
    const jos = await streamOn(row.id, { personId: jo.id });
    expect(await session.storeCardAway(past())).toBe(true);
    expect(JSON.parse(await call)).toMatchObject({ deferred: [QUESTION.question], steppedAway: true });
    expect(await storedCardsForSession(row.id)).toMatchObject([{ question: QUESTION.question, toPerson: bo }]);
    await jos();
  });

  it("is refused before anything is asked where the name is nobody who steers there", async () => {
    const { row, session } = await anExploration();
    await expect(askQuestionsHook(row.id)({ questions: [{ ...QUESTION, to: "Ann Nobody" }], remaining_estimate: 0 })).rejects.toThrow(
      /^Nobody called Ann Nobody is known here\. The people who steer here are .*Bo Lind.*\./,
    );
    expect(session.status).toBe("running");
    expect(await storedCardsForSession(row.id)).toEqual([]);
  });
});
