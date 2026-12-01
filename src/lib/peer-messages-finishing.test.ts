/**
 * A peer's message to a session that is finishing (AFK-4416): afk's relay
 * holds it for that session's end and then delivers it as to one that has
 * ended, in the same call, and never throws out of the `SendMessage` hook.
 * A throw there was a 500 the sender's runner resent for a minute before the
 * CLI gave up on the hook.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import type { LiveSessionFace } from "@/lib/live-session-face";
import { liveSessions } from "@/lib/live-sessions";
import { peerMessages } from "@/lib/peer-messages";
import { peerMessageSent } from "@/lib/domain/peer-outcomes";
import { createProduct, getProduct, setTodoOnActivity } from "@/lib/store/bound/products";
import { createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { initMessage, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

const added: string[] = [];
let n = 0;

afterEach(() => {
  for (const id of added.splice(0)) liveSessions.live.delete(id);
});

/** A Do in a pod sending as `name`. */
function aSender(name = `sender/do/X-${++n}`): LiveSessionFace {
  const id = `sender-${++n}`;
  return {
    id,
    asRelayPeer: async () => ({ id, name, clientId: PERSONAL_CLIENT_ID, pull: true, busy: true }),
    clientId: async () => PERSONAL_CLIENT_ID,
  } as unknown as LiveSessionFace;
}

/** A live Do on a todo on Activity, its turn ended and its input closed: finishing, its process not yet gone. */
async function aFinishingDo() {
  const product = (await getProduct((await createProduct(`A finishing product ${++n}`, { clientId: PERSONAL_CLIENT_ID })).id))!;
  const todo = await createTodo(product.id, "The work", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  const name = `${product.slug}/do/${todo.ref}`;
  const cli = new ScriptedCli();
  const session = new LiveSession(row.id, async () => ({ ...testSpec(), name }), { query: cli.fn, finishGraceMs: 60_000 });
  liveSessions.live.set(row.id, session);
  added.push(row.id);
  await session.start({ text: "go" });
  cli.push(initMessage(`cli-${row.id}`));
  expect(await until(() => session.status === "running")).toBe(true);
  session.endAfterTurn();
  cli.push(resultMessage());
  expect(await until(() => cli.promptStreamEnded)).toBe(true);
  expect(session.inputQueue.isClosed).toBe(true);
  expect(liveSessions.live.get(row.id)).toBe(session);
  return { todo, name, cli, session };
}

describe("a peer's message to a session that is finishing (AFK-4416)", () => {
  it("is held for its end and saved for the Do's revive, in the same call, with nothing thrown", async () => {
    const d = await aFinishingDo();
    const sent = peerMessages.send(aSender("afk-x/do/X-1"), "afk-x/do/X-1", d.name, "Landing now.");
    let said: string | null | undefined;
    void sent.then((s) => (said = s));
    await new Promise((r) => setTimeout(r, 50));
    expect(said).toBeUndefined();
    d.cli.close();
    expect(await until(() => said !== undefined, 5_000)).toBe(true);
    expect(said).toMatch(/^Saved — not an error/);
    expect(peerMessageSent("SendMessage", said!)).toBe(true);
    expect(d.cli.prompts.some((p) => p.includes("Landing now."))).toBe(false);
    expect((await untoldDoMessagesFor(d.todo.id)).map((m) => m.message)).toEqual([expect.stringContaining("Landing now.")]);
  });

  it("tells the sender it is held where the end outlasts the deadline, and saves it once the end comes", async () => {
    const d = await aFinishingDo();
    const said = await peerMessages.relayMessage(aSender("afk-x/do/X-2"), d.name, "Plan: a.ts.", Date.now() + 50);
    expect(said).toMatch(/^Held — not an error\. .* is finishing/);
    expect(peerMessageSent("SendMessage", said!)).toBe(true);
    expect(await untoldDoMessagesFor(d.todo.id)).toEqual([]);
    d.cli.close();
    expect(await until(async () => (await untoldDoMessagesFor(d.todo.id)).length === 1, 5_000)).toBe(true);
    expect((await untoldDoMessagesFor(d.todo.id))[0].message).toContain("Plan: a.ts.");
  });

  it("answers that nobody live has the name where the session that ended was no Do on Activity", async () => {
    const d = await aFinishingDo();
    let said: string | null | undefined;
    void peerMessages.send(aSender("afk-x/do/X-5"), "afk-x/do/X-5", d.name, "Hello.").then((s) => (said = s));
    await new Promise((r) => setTimeout(r, 50));
    expect(said).toBeUndefined();
    // Taken off Activity while it finishes, as a close takes it.
    await setTodoOnActivity(BY_PLATFORM, d.todo.id, false);
    d.cli.close();
    expect(await until(() => said !== undefined, 5_000)).toBe(true);
    expect(said).toMatch(/^Not delivered\. No live session/);
    expect(await untoldDoMessagesFor(d.todo.id)).toEqual([]);
  });

  it("holds a message whose push meets an input closed since the check, rather than throwing", async () => {
    let atEnd: (() => Promise<unknown>) | null = null;
    const closed = { isClosed: false };
    const target = {
      id: `target-${++n}`,
      asRelayPeer: async () => ({ id: target.id, name: "afk-x/do/X-3", clientId: PERSONAL_CLIENT_ID, pull: true, busy: false }),
      inputQueue: closed,
      holdsWordsForTurnEnd: () => false,
      whenTurnEnds: (_key: string, fn: () => Promise<unknown>) => void (atEnd = fn),
      receivePeerMessage: async () => {
        closed.isClosed = true;
        throw new Error("the session's input has closed, so nothing more reaches it");
      },
    } as unknown as LiveSessionFace;
    liveSessions.live.set(target.id, target);
    added.push(target.id);
    const sent = peerMessages.relayMessage(aSender(), "afk-x/do/X-3", "Raced.");
    expect(await until(() => atEnd !== null)).toBe(true);
    liveSessions.live.delete(target.id);
    await atEnd!();
    expect(await sent).toMatch(/^Not delivered\. No live session/);
  });

  it("routes it at once where the session ended between the check and the push", async () => {
    const target = {
      id: `target-${++n}`,
      asRelayPeer: async () => ({ id: target.id, name: "afk-x/do/X-6", clientId: PERSONAL_CLIENT_ID, pull: true, busy: false }),
      inputQueue: { isClosed: false },
      holdsWordsForTurnEnd: () => false,
      whenTurnEnds: () => {},
      receivePeerMessage: async () => {
        // Its input closed and its process went: out of the live map, its turn ends already run.
        target.inputQueue.isClosed = true;
        liveSessions.live.delete(target.id);
        throw new Error("the session's input has closed, so nothing more reaches it");
      },
    } as unknown as LiveSessionFace & { inputQueue: { isClosed: boolean } };
    liveSessions.live.set(target.id, target);
    added.push(target.id);
    expect(await peerMessages.relayMessage(aSender(), "afk-x/do/X-6", "Late.")).toMatch(/^Not delivered\. No live session/);
  });

  it("still throws what isn't a closed input", async () => {
    const target = {
      id: `target-${++n}`,
      asRelayPeer: async () => ({ id: target.id, name: "afk-x/do/X-4", clientId: PERSONAL_CLIENT_ID, pull: true, busy: false }),
      inputQueue: { isClosed: false },
      holdsWordsForTurnEnd: () => false,
      receivePeerMessage: async () => {
        throw new Error("something else");
      },
    } as unknown as LiveSessionFace;
    liveSessions.live.set(target.id, target);
    added.push(target.id);
    await expect(peerMessages.relayMessage(aSender(), "afk-x/do/X-4", "Hi.")).rejects.toThrow("something else");
  });
});
