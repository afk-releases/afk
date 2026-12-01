/**
 * A peer's message lost on its way to an ended role (AFK-10898), in each
 * order its loss and its sender's hook call can come: told before a try of
 * the same message answers, the answer names it; found by the boot while
 * the runner's resend of the cut call is in flight, the sender is told
 * nothing now and that call's answer says so; and told after the answer to
 * a Do whose turn then parks it, the word is kept for its revive unless its
 * engine heard it first; and where that turn closes its todo, so that no
 * revive comes, the Do takes one more turn on the word.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import type { LiveSessionFace } from "@/lib/live-session-face";
import { liveSessions } from "@/lib/live-sessions";
import { owedAnswers } from "@/lib/owed-answers";
import { PEER_LOSS_KEEP_MS, peerMessages } from "@/lib/peer-messages";
import { createProduct, getProduct, setTodoOnActivity } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, listSessionEvents, setSessionCliId } from "@/lib/store/bound/sessions";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { platformText } from "@/lib/platform-text";
import { peerMessageSent } from "@/lib/domain/peer-outcomes";
import { LOSS_TURN_WAIT } from "@/lib/session-turn-ends";
import { initMessage, requestBegins, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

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

/** A Do on a todo on Activity, live and mid-turn. */
async function aLiveDo() {
  const product = (await getProduct((await createProduct(`A sending product ${++n}`, { clientId: PERSONAL_CLIENT_ID })).id))!;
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
  return { product, todo, row, name, cli, session };
}

/** A sender whose hook call is `id`'s, sending as `name` from a pod, whose call waits on `gate` where given. */
function aSenderFace(id: string, name: string, gate?: Promise<void>): LiveSessionFace {
  return {
    id,
    asRelayPeer: async () => {
      await gate;
      return { id, name, clientId: PERSONAL_CLIENT_ID, pull: true, busy: true };
    },
    clientId: async () => PERSONAL_CLIENT_ID,
  } as unknown as LiveSessionFace;
}

/** A live session in another pod named `name`, which hears what the relay delivers. */
function aHearingPeer(name: string): LiveSessionFace {
  const id = `peer-${++n}`;
  const peer = {
    id,
    asRelayPeer: async () => ({ id, name, clientId: PERSONAL_CLIENT_ID, pull: true, busy: false }),
    inputQueue: { isClosed: false },
    holdsWordsForTurnEnd: () => false,
    receivePeerMessage: async () => {},
  } as unknown as LiveSessionFace;
  liveSessions.live.set(id, peer);
  added.push(id);
  return peer;
}

const lostTo = "afk-x/role/X-9";
const text = "X-1 landed; the live check is X-2.";
const lostWords = (to: string, why: string, t: string) => platformText(`Lost: ${to} (${why}): ${t}`);

describe("a peer's message lost on its way to an ended role (AFK-10898)", () => {
  it("names a loss told before a try of the same message answers, in that answer alone", async () => {
    const d = await aLiveDo();
    await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, "X-9", "the platform restarted before this turn finished", text);
    expect(await until(() => d.cli.prompts.some((p) => p.includes("was not delivered after all")))).toBe(true);

    aHearingPeer("afk-x/do/X-7");
    const said = await peerMessages.send(aSenderFace(d.row.id, d.name), d.name, "afk-x/do/X-7", text);
    expect(said).toMatch(
      /^Delivered — not an error\. .* The platform told you an earlier try of this message was not delivered \(the platform restarted before this turn finished\): this try carried it again, so don't send it again for that note\.$/,
    );
    // The note comes last, so the transcript still reads the send as delivered.
    expect(peerMessageSent("SendMessage", said!)).toBe(true);
    // Taken once: the next try says only what became of it.
    expect(await peerMessages.send(aSenderFace(d.row.id, d.name), d.name, lostTo, text)).toMatch(/^Not delivered\. No live session/);
    // Another message from the same sender names no loss.
    await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, "X-9", "a reason", text);
    expect(await peerMessages.send(aSenderFace(d.row.id, d.name), d.name, lostTo, "Something else.")).toMatch(/^Not delivered\. No live session/);
  });

  it("forgets a loss told longer ago than it keeps one", async () => {
    const d = await aLiveDo();
    await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, "X-9", "a reason", text);
    const later = new Date(Date.now() + PEER_LOSS_KEEP_MS.ms + 1_000);
    expect(await peerMessages.send(aSenderFace(d.row.id, d.name), d.name, lostTo, text, later)).toMatch(/^Not delivered\. No live session/);
  });

  it("tells nothing at the boot to a sender whose call carrying it is in flight, and that call's answer says so", async () => {
    const { tellLostPeerMessages } = await import("./session-boot-sweep");
    const d = await aLiveDo();
    // The role's start the restart took, carrying the Do's message.
    const role = await createSession("product", d.product.id, "Message for X-9", "tech_lead");
    await appendSessionEvent(role.id, "peer_message_revived", { session: "X-9", from: d.name, text });
    await appendSessionEvent(role.id, "status", { status: "starting" });
    await appendSessionEvent(role.id, "error", { message: "the platform restarted before this turn finished" });

    // The runner's resend of the cut call, in flight on this server.
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const sent = peerMessages.send(aSenderFace(d.row.id, d.name, gate), d.name, lostTo, text);

    expect(await tellLostPeerMessages([role.id])).toBe(0);
    expect((await listSessionEvents(d.row.id)).some((e) => e.type === "peer_message_lost")).toBe(false);
    expect(await untoldDoMessagesFor(d.todo.id)).toEqual([]);

    open();
    expect(await sent).toMatch(/^Not delivered\. No live session.* An earlier try of this message was cut \(the platform restarted before this turn finished\), and this try carried it again\.$/);
  });

  it("still tells the sender at the boot where no call of it is in flight", async () => {
    const { tellLostPeerMessages } = await import("./session-boot-sweep");
    const d = await aLiveDo();
    const role = await createSession("product", d.product.id, "Message for X-9", "tech_lead");
    await appendSessionEvent(role.id, "peer_message_revived", { session: "X-9", from: d.name, text });
    await appendSessionEvent(role.id, "status", { status: "starting" });
    await appendSessionEvent(role.id, "error", { message: "the platform restarted before this turn finished" });
    // A call of another message is in flight, which is no try of this one.
    let open!: () => void;
    const sent = peerMessages.send(aSenderFace(d.row.id, d.name, new Promise<void>((r) => (open = r))), d.name, lostTo, "Other words.");

    expect(await tellLostPeerMessages([role.id])).toBe(1);
    expect(await until(() => d.cli.prompts.some((p) => p.includes("Your message to X-9 was not delivered after all")))).toBe(true);
    open();
    expect(await sent).toMatch(/^Not delivered\. No live session/);
  });

  it("keeps a loss told live after the answer for the Do's revive, where its turn parks it before its engine heard it", async () => {
    const d = await aLiveDo();
    await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "its CLI exited before its first turn", text);
    expect(await until(() => d.cli.prompts.some((p) => p.includes("was not delivered after all")))).toBe(true);
    // Told, so nothing is waiting for the revive yet.
    expect(await untoldDoMessagesFor(d.todo.id)).toEqual([]);

    // Its turn ends on a park, its engine never having begun a request after the word.
    d.session.endAfterTurn();
    d.cli.push(resultMessage());
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);

    // The revive puts back what it never heard, and tells it.
    expect(await owedAnswers.untellUnheard(d.todo.id, d.row.id)).toBe(1);
    const [kept] = await untoldDoMessagesFor(d.todo.id);
    expect(kept.message).toContain(`Your message to ${lostTo} was not delivered after all`);
    expect(kept.event.type).toBe("peer_message_lost");
  });

  it("tells a loss again at no revive where the Do's engine heard it", async () => {
    const d = await aLiveDo();
    await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "a reason", text);
    await requestBegins(d.cli, d.row.id, "was not delivered after all");
    d.session.endAfterTurn();
    d.cli.push(resultMessage());
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(await owedAnswers.untellUnheard(d.todo.id, d.row.id)).toBe(0);
    expect(await untoldDoMessagesFor(d.todo.id)).toEqual([]);
  });

  it("saves a loss for a Do already finishing, for the revive its park brings", async () => {
    const d = await aLiveDo();
    d.session.endAfterTurn();
    d.cli.push(resultMessage());
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "a reason", text, lostWords);
    d.cli.close();
    expect(await until(async () => (await untoldDoMessagesFor(d.todo.id)).length === 1, 5_000)).toBe(true);
    expect(d.cli.prompts.some((p) => p.includes("Lost:"))).toBe(false);
  });

  describe("a Do whose turn closes its todo (AFK-10898)", () => {
    /** The Do closes its own todo, as `close_todo` does, and its turn ends. */
    async function closesItsTodo(d: Awaited<ReturnType<typeof aLiveDo>>) {
      await setTodoState(BY_PLATFORM, d.todo.id, "closed", "done", d.row.id);
      d.session.endAfterTurn();
      d.cli.push(resultMessage());
    }

    it("takes one more turn on a lost message it never heard, and closes at that turn's end", async () => {
      const d = await aLiveDo();
      await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "a reason", text);
      expect(await until(() => d.cli.prompts.some((p) => p.includes("was not delivered after all")))).toBe(true);
      await closesItsTodo(d);
      await new Promise((r) => setTimeout(r, 300));
      expect(d.cli.promptStreamEnded).toBe(false);

      // The CLI's turn on the word: it begins a request after it, so it heard it.
      await requestBegins(d.cli, d.row.id);
      d.cli.push(resultMessage());
      expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    });

    it("closes once no turn begins within its wait", async () => {
      const wait = LOSS_TURN_WAIT.ms;
      LOSS_TURN_WAIT.ms = 200;
      try {
        const d = await aLiveDo();
        await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "a reason", text);
        expect(await until(() => d.cli.prompts.some((p) => p.includes("was not delivered after all")))).toBe(true);
        await closesItsTodo(d);
        expect(await until(() => d.cli.promptStreamEnded, 3_000)).toBe(true);
      } finally {
        LOSS_TURN_WAIT.ms = wait;
      }
    });

    it("closes at once where its engine heard the word", async () => {
      const d = await aLiveDo();
      await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "a reason", text);
      await requestBegins(d.cli, d.row.id, "was not delivered after all");
      await closesItsTodo(d);
      expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    });

    it("closes at once where its todo is still open, its revive telling the word", async () => {
      const d = await aLiveDo();
      await peerMessages.tellPeerLost({ todoId: d.todo.id, sessionId: d.row.id }, lostTo, "a reason", text);
      expect(await until(() => d.cli.prompts.some((p) => p.includes("was not delivered after all")))).toBe(true);
      d.session.endAfterTurn();
      d.cli.push(resultMessage());
      expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    });
  });
});
