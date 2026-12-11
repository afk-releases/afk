/**
 * A question a dead process left on screen (AFK-13834).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { storeHooks } from "@/lib/session-hooks";
import { Transcript } from "@/lib/transcript";
import { openDeferredQuestionsOfSession } from "@/lib/store/bound/deferred-questions";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, listSessionEvents, setSessionCliId } from "@/lib/store/bound/sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { ScriptedCli, testSpec, drain, until, running } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
/** Run while the dead life reads the log, as a revive landing in that read would. */
const duringRead = vi.hoisted(() => ({ run: null as null | (() => void) }));
vi.mock("./store/bound/sessions", async (real) => {
  const db = await real<typeof import("./store/bound/sessions")>();
  return {
    ...db,
    openGrill: async (...args: Parameters<typeof db.openGrill>) => {
      const open = await db.openGrill(...args);
      duringRead.run?.();
      duringRead.run = null;
      return open;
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

const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
let n = 0;
const QUESTION = {
  question: "Keep the old export, or drop it?",
  header: "Old export",
  options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }],
};
const NEXT = {
  question: "Archive the old files too?",
  header: "Old files",
  options: [{ label: "Archive them", recommended: true }, { label: "Leave them" }],
};

/** A product with no sitting, and a session row on it with nothing live yet. */
async function aRow() {
  const product = await createProduct(`A dead-question product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  const row = await createSession("product", product.id, "Old exports");
  await setSessionCliId(row.id, `cli-${row.id}`);
  return { product, row };
}

/** A new life for the row, live in the map and mid-turn on its first prompt. */
async function aLife(row: { id: string }, productId: string) {
  const cli = new ScriptedCli();
  const session = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, productId) }), { query: cli.fn });
  live.set(row.id, session);
  await running(cli, session);
  return { cli, session };
}

/** A live session asking QUESTION on its card, in a turn the user is in. */
async function asking() {
  const { product, row } = await aRow();
  const { cli, session } = await aLife(row, product.id);
  await livePresence.userJoined(row.id);
  void session.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
  expect(await until(() => session.status === "awaiting_permission")).toBe(true);
  expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);
  return { product, row, cli, session };
}

/** What the conversation draws now, read from the log as a viewer would. */
async function drawn(id: string) {
  const t = new Transcript();
  for (const e of await listSessionEvents(id)) t.apply(e);
  return t.grill;
}

describe("a question its process left on screen", () => {
  it("is taken down when the process dies", async () => {
    const { row, cli, session } = await asking();
    cli.fail(new Error("its runner went"));
    expect(await until(() => session.status === "error")).toBe(true);
    await drain();
    expect(await drawn(row.id)).toBeNull();
    // A press reaching the dead life, still in the map a while, is refused rather than taken.
    expect(await session.answerQuestion(QUESTION.question, ["Drop it"])).toBe(false);
  });

  it("is left alone where a revive already holds the id, whose start clears it", async () => {
    const { product, row, cli, session } = await asking();
    // The revive's new life, in the map before the dead one's pump ends.
    const next = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, product.id) }), { query: new ScriptedCli().fn });
    live.set(row.id, next);
    cli.fail(new Error("its runner went"));
    expect(await until(() => session.status === "error")).toBe(true);
    await drain();
    expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);
  });

  it("is left alone where a revive takes the id while the dead life reads the log", async () => {
    const { product, row, cli, session } = await asking();
    const next = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, product.id) }), { query: new ScriptedCli().fn });
    duringRead.run = () => live.set(row.id, next);
    cli.fail(new Error("its runner went"));
    expect(await until(() => session.status === "error")).toBe(true);
    await drain();
    expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);
  });

  it("is taken down when the session starts again, before it can ask", async () => {
    const { product, row } = await aRow();
    // The last process's question, which nothing closed in the log.
    await appendSessionEvent(row.id, "grill", { current: QUESTION, upcoming: [], settled: [], estimate: 0 });
    expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);
    await aLife(row, product.id);
    expect(await drawn(row.id)).toBeNull();
  });

  it("is asked again by the revived life as one copy, and answered there", async () => {
    const { product, row, cli, session } = await asking();
    cli.fail(new Error("its runner went"));
    expect(await until(() => session.status === "error")).toBe(true);
    const { session: revived } = await aLife(row, product.id);
    await livePresence.userJoined(row.id);
    const answer = revived.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    expect(await until(() => revived.status === "awaiting_permission")).toBe(true);
    expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
    expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);
    expect(await revived.answerQuestion(QUESTION.question, ["Drop it"])).toBe(true);
    expect(await answer).toMatch(/Drop it/);
  });
});

describe("a person who answers a question live", () => {
  it("joins the turn, so the question after it reaches them live", async () => {
    const { product, row } = await aRow();
    const { session } = await aLife(row, product.id);
    // Unowned, with one person in the turn: the question is theirs to see live.
    session.ownerId = null;
    await livePresence.userJoined(row.id, "person-a");
    const first = session.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    // Another person answers it, and their answer takes the work.
    expect(await session.answerQuestion(QUESTION.question, ["Drop it"], undefined, "person-b")).toBe(true);
    session.ownerId = "person-b";
    await first;
    void session.askQuestions({ questions: [NEXT], remaining_estimate: 0 });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
    expect((await drawn(row.id))?.current.question).toBe(NEXT.question);
  });
});
