import { savePushDevice } from "../store/bound/push";
import { appendSessionEvent, createSession, setSessionCliId, setSessionStatus } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { BY_HUMAN } from "../domain/todos";
import { macPerson } from "../people";
import { PERSON_HEADER } from "../sign-in";
import { registerScreen } from "../screens";
import { LiveSession } from "../live-session";
import { livePresence } from "../live-presence";
import { ScriptedCli, running, testSpec, until } from "../session-manager-testing";
import { registerSimulator } from "../simulators";
import type { ActionBudget, Board } from "./harness";

/** What a browser sends as its user agent: `isAutomated` keeps nothing from anything else. */
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

/** The manager's live map, which its own tests register a scripted session in. */
const liveMap = () => (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;

/**
 * A live exploration on the first product, mid-turn on a scripted CLI, as
 * the session manager's own tests make one (`session-manager-testing.ts`):
 * one that can be handed a tool call, which the harness's quiet CLI cannot.
 */
async function liveExploration(b: Board, what: string) {
  const row = await createSession("product", b.products[0].id, `${what} ${b.step}`);
  await setSessionCliId(row.id, `cli-${row.id}`);
  const cli = new ScriptedCli();
  const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
  liveMap().set(row.id, session);
  await running(cli, session);
  return { id: row.id, cli, session };
}

/** An exploration on the first product whose process has stopped, resumable, written to today: in Open (AFK-2460). */
async function endedExploration(b: Board, what: string) {
  const row = await createSession("product", b.products[0].id, `${what} ${b.step}`);
  await setSessionCliId(row.id, `cli-${row.id}`);
  await appendSessionEvent(row.id, "user_input", { text: "Look at the export." });
  await setSessionStatus(row.id, "ended");
  return row.id;
}

const question = (b: Board) => ({
  question: `Keep the old export, or drop it? (${b.step})`,
  header: "Old export",
  options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }],
});

/** A live exploration with a question on its card, the user in its turn so it is on the slot rather than stored. */
async function asking(b: Board) {
  const s = await liveExploration(b, "Asking");
  await livePresence.userJoined(s.id);
  const q = question(b);
  void s.session.askQuestions({ questions: [q], remaining_estimate: 0 });
  if (!(await until(() => s.session.status === "awaiting_permission"))) throw new Error("the question never reached its card");
  return { ...s, question: q.question };
}

/** A live exploration with a plain tool card up: a call afk's own card asks the user about. */
async function permissionUp(b: Board) {
  const s = await liveExploration(b, "Asking leave");
  await livePresence.userJoined(s.id);
  void s.session.card.open("Bash", { command: `ls ${b.step}` }, { signal: new AbortController().signal });
  if (!(await until(() => s.session.pendingPermission !== null))) throw new Error("the tool call never reached its card");
  return { ...s, requestId: s.session.pendingPermission!.requestId };
}

/** A browser subscription's endpoint on a push service's host (AFK-11908), never reached: `web-push` is stubbed in the test. */
const endpoint = (b: Board) => `https://fcm.googleapis.com/fcm/send/budget-${b.step}`;

/** Assigning work is a person's press alone (AFK-13841): the Mac's one person presses it. */
const asPerson = (p: { id: string }) => ({ [PERSON_HEADER]: `person:${p.id}` });

/** sessions' actions (AFK-3676): a session's controls, its cards and its owner, the terminal drawer, pushes and usage. */
export const SESSION_ACTIONS: Record<string, ActionBudget> = {
  // A pick on the question card (`useSession`'s `answerQuestion`).
  "POST /api/sessions/[id]/answer": {
    arrange: async (b) => {
      const s = await asking(b);
      return { params: { id: s.id }, body: { question: s.question, labels: ["Drop it"] } };
    },
  },
  // Reply in my own words: the card turned down.
  "POST /api/sessions/[id]/answer#decline": { arrange: async (b) => ({ params: { id: (await asking(b)).id }, body: { decline: true } }) },
  // End on a live session: recorded, and its process reaped.
  "POST /api/sessions/[id]/end": { arrange: async (b) => ({ params: { id: (await liveExploration(b, "Ended")).id }, body: {} }) },
  // End on an exploration whose process has stopped but is still in Open (AFK-2460).
  "POST /api/sessions/[id]/end#stopped": { arrange: async (b) => ({ params: { id: await endedExploration(b, "Stopped") }, body: {} }) },
  "POST /api/sessions/[id]/interrupt": { arrange: async (b) => ({ params: { id: (await liveExploration(b, "Interrupted")).id } }) },
  // The Inbox's Let it go, on a session that ended holding a finding it took over.
  "POST /api/sessions/[id]/let-go": {
    arrange: async (b) => {
      const id = await endedExploration(b, "Holding");
      await appendSessionEvent(id, "finding_taken", { todo: b.products[0].hub.ref, questions: ["Q"] });
      return { params: { id }, body: {} };
    },
  },
  // The composer, to a live session: no transaction, so it waits its turn behind none (AFK-8224).
  "POST /api/sessions/[id]/message": {
    most: { statements: 6, by: "AFK-8224" },
    arrange: async (b) => ({ params: { id: (await liveExploration(b, "Spoken to")).id }, body: { text: "Carry on." } }),
  },
  // The composer, or the Inbox's revive, to a stopped one: a fresh process on its conversation, on the quiet CLI.
  "POST /api/sessions/[id]/message#revive": {
    most: { statements: 19, by: "AFK-8224" },
    arrange: async (b) => ({ params: { id: await endedExploration(b, "Revived") }, body: { text: "Carry on." } }),
  },
  // Start again on a conversation a restart took before its first turn (AFK-5904): a fresh process under its row.
  "POST /api/sessions/[id]/message#again": {
    most: { statements: 22, by: "AFK-8224" },
    arrange: async (b) => {
      const row = await createSession("product", b.products[0].id, `Lost first turn ${b.step}`);
      await appendSessionEvent(row.id, "user_input", { text: "Look at the export.", person: { id: "budget-person", name: "Budget" } });
      await appendSessionEvent(row.id, "error", { message: "the platform restarted before this turn finished" });
      await setSessionStatus(row.id, "error");
      return { params: { id: row.id }, body: { again: true } };
    },
  },
  "POST /api/sessions/[id]/model": {
    arrange: async (b) => ({ params: { id: (await liveExploration(b, "Switched")).id }, body: { model: "claude-opus-5" } }),
  },
  // The effort dial, the picker's other half.
  "POST /api/sessions/[id]/model#effort": {
    arrange: async (b) => ({ params: { id: (await liveExploration(b, "Dialled")).id }, body: { effort: "high" } }),
  },
  // The override on an answer the todo's origin gave (`SessionPanel`): its `origin_answered` written as the route leaves it.
  "POST /api/sessions/[id]/override": {
    arrange: async (b) => {
      const s = await liveExploration(b, "Overridden");
      const q = question(b);
      const p = b.products[0];
      await appendSessionEvent(s.id, "origin_answered", { question: q, origin: p.originRef, originSessionId: p.origin, answer: "Keep it" });
      return { params: { id: s.id }, body: { question: q.question, labels: ["Drop it"] } };
    },
  },
  // Allow on a plain tool card, recorded as the person's.
  "POST /api/sessions/[id]/permission": {
    arrange: async (b) => {
      const s = await permissionUp(b);
      return { params: { id: s.id }, body: { requestId: s.requestId, allow: true } };
    },
  },
  // An exploration's Details: the session's own owner.
  "PATCH /api/sessions/[id]/owner": {
    arrange: async (b) => {
      const id = (await createSession("product", b.products[0].id, `Reassigned ${b.step}`)).id;
      return { params: { id }, body: { personId: (await macPerson()).id }, headers: asPerson(await macPerson()) };
    },
  },
  // A Do's Details: its todo's owner moves.
  "PATCH /api/sessions/[id]/owner#do": {
    arrange: async (b) => {
      const todo = await createTodo(b.products[0].id, `Owned ${b.step}`, BY_HUMAN, "A todo whose Do is reassigned.");
      const id = (await createSession("todo", todo.id, "Do", "do")).id;
      return { params: { id }, body: { personId: (await macPerson()).id }, headers: asPerson(await macPerson()) };
    },
  },
  // Take control of a session's browser: its screen registered in memory, with no Chrome behind it.
  "POST /api/sessions/[id]/screens/control": {
    arrange: async (b) => {
      const s = await liveExploration(b, "Watched");
      registerScreen(s.id, null);
      return { params: { id: s.id }, body: { control: true } };
    },
  },
  // Hand back, mid-turn: the session owes the note on its next browser call.
  "POST /api/sessions/[id]/screens/control#hand-back": {
    arrange: async (b) => {
      const s = await liveExploration(b, "Handed back");
      registerScreen(s.id, null);
      await s.session.takeScreenControl();
      return { params: { id: s.id }, body: { control: false } };
    },
  },
  // A quarter turn of a simulator's picture: its lease registered in memory, on a udid no device has, so nothing listens.
  "POST /api/sessions/[id]/screens/rotate": {
    arrange: async (b) => {
      const id = `rotated-${b.step}`;
      const leaseId = registerSimulator(id, { udid: `budget-${b.step}`, name: "iPhone", size: { w: 390, h: 844 } });
      return { params: { id }, body: { screen: `sim-${leaseId}` } };
    },
  },
  // Off a hub there is no terminal (AFK-2282): an open answers 409 before it reads anything.
  "POST /api/terminal": { arrange: async () => ({ params: {}, body: {} }), status: 409 },
  // The pty server is stood in by the test's setup: a port, and the tickets it keeps.
  "POST /api/terminal/ticket": { arrange: async () => ({ params: {}, headers: { origin: "http://localhost:2350" } }) },
  // A tab's close, which off a hub answers 409 before it reads anything.
  "DELETE /api/terminal/[id]": { arrange: async (b) => ({ params: { id: `shell-${b.step}` } }), status: 409 },
  // Turn pushes on: the subscription kept, and a test push sent to it (to the stub).
  "POST /api/push": {
    arrange: async (b) => ({ params: {}, body: { endpoint: endpoint(b), keys: { p256dh: "p256dh", auth: "auth" } }, headers: { "user-agent": BROWSER } }),
  },
  "DELETE /api/push": {
    arrange: async (b) => {
      await savePushDevice(endpoint(b), "p256dh", "auth", BROWSER, null);
      return { params: {}, body: { endpoint: endpoint(b) } };
    },
  },
  // `UsageRecorder`'s page view, from a browser, so it is kept.
  "POST /api/usage": {
    status: 204,
    arrange: async () => ({ params: {}, body: { kind: "view", route: "/products/[id]", viewport: "desktop" }, headers: { "user-agent": BROWSER } }),
  },
  // `usePageWaits`'s report of an opening and two keys (AFK-14906), from a browser, so it is kept.
  "POST /api/page-waits": {
    status: 204,
    arrange: async () => ({
      params: {},
      body: { engine: "webkit", viewport: "desktop", waits: [{ measure: "open", band: "under-500", ms: [412] }, { measure: "key", band: "under-500", ms: [9, 31] }] },
      headers: { "user-agent": BROWSER },
    }),
  },
  // `BrowserErrorRecorder`'s report of a throw (AFK-2872), from a browser.
  "POST /api/browser-errors": {
    status: 204,
    arrange: async (b) => ({
      params: {},
      body: {
        kind: "window",
        name: "TypeError",
        message: `x is undefined (${b.step})`,
        stack: "TypeError: x is undefined\n    at Pane (https://board.example/_next/c.js:1:2)",
        route: "/todos/[ref]",
        build: "budget",
        serverBuild: "budget",
        viewport: "desktop",
        hidden: false,
      },
      headers: { "user-agent": BROWSER },
    }),
  },
};
