/**
 * Whether a Do heard what it was told, decided in the order its engine took
 * the words (AFK-10649): each case a stored time misread, through a real
 * `RunnerLink` — a pulling runner's inbox and outbox, played by a runner of
 * the test's own that keeps the real `TakenLedger` — and a real adoption
 * through `linkFor`, as a hub's restart adopts every busy Do.
 *
 * One of the session manager's test files (AFK-3334, AFK-5221). The rest of
 * their shared world lives in session-manager-testing.ts, which also says
 * why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { takenFrame, TakenLedger } from "@/lib/engine-taken";
import { LiveSession } from "@/lib/live-session";
import { hashToken, linkFor, liveLink, type RunnerLink } from "@/lib/runner-link";
import { heldLinks } from "@/lib/runner-auth";
import { RUNNER_PROTOCOL, type RunnerHello } from "@/lib/runner-protocol";
import { sessionManager } from "@/lib/session-manager";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { connection } from "@/lib/store/bound/connection";
import { answerDeferredQuestion, deferQuestion, getDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { createProduct } from "@/lib/store/bound/products";
import { createSession, setSessionCliId, setSessionRunner } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { RETELL_EVERY_MS, RETELL_SETTLE_MS } from "@/lib/retell-unreceived";
import { testSpec, until } from "./session-manager-testing";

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

const REQUESTING = { type: "system", subtype: "status", status: "requesting" };
type Input = { message: { uuid?: string; message?: { content?: unknown } } };

/**
 * A pulling runner, as `runner/runner.mts` keeps its half: what it takes from
 * its inbox it receives in its ledger, it frames each uuid once as its
 * engine takes it, and its hello names what it has no acknowledged frame for.
 */
class PodRunner {
  readonly ledger = new TakenLedger();
  readonly inputs: Input["message"][] = [];
  private seq = 0;
  private acked = 0;
  private after = 0;
  private replies: { id: string; reply: unknown }[] = [];

  constructor(readonly sessionId: string, readonly token: string, private readonly takes = true) {}

  hello(busy = false): RunnerHello {
    return {
      protocol: RUNNER_PROTOCOL,
      pid: 7,
      cliPid: 8,
      port: 41000,
      seq: this.seq,
      busy,
      pull: true,
      ...(this.takes ? { takes: true, received: this.ledger.received(this.acked) } : {}),
    };
  }

  /** Say hello to whichever server holds the session now, adopting it where none does. */
  async helloTo(): Promise<RunnerLink> {
    return (await linkFor(this.sessionId, this.token, this.hello()))!;
  }

  /** Take what the server asks of it now, as its long poll does, answering each. */
  async take(link: RunnerLink): Promise<Input["message"][]> {
    const items = await link.poll(this.after, this.replies, 200);
    this.replies = items.map((i) => ({ id: i.id, reply: {} }));
    const took: Input["message"][] = [];
    for (const item of items) {
      this.after = Math.max(this.after, item.seq);
      if (item.route !== "/input" || "end" in (item.body as object)) continue;
      const message = (item.body as Input).message;
      this.ledger.receive(message);
      took.push(message);
      this.inputs.push(message);
    }
    await link.poll(this.after, this.replies, 0);
    this.replies = [];
    return took;
  }

  /** What its CLI wrote, through the outbox. */
  async send(link: RunnerLink, ...messages: unknown[]): Promise<void> {
    const entries = messages.map((message) => ({ seq: ++this.seq, message }));
    this.acked = Math.max(this.acked, await link.deliver(entries));
  }

  /** Its engine took the message `uuid` names: the frame, once. */
  async took(link: RunnerLink, uuid: string): Promise<void> {
    if (!this.ledger.take(uuid)) return;
    const entries = [{ seq: ++this.seq, message: takenFrame(uuid) }];
    this.ledger.framed(uuid, this.seq);
    this.acked = Math.max(this.acked, await link.deliver(entries));
  }
}

describe("heard in the order the engine took the words (AFK-10649)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const realFactory = sessionManager.liveSession;
  let n = 0;

  beforeEach(() => {
    sessionManager.liveSession = (id) => new LiveSession(id, async () => testSpec(), { query: () => { throw new Error("adopted, never spawned"); } });
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A Do on its todo whose runner the hub adopts from its hello, and a sitting answer for it, untold. */
  async function adoptedDo(opts: { takes?: boolean } = {}) {
    const product = await createProduct(`Heard in order ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Told while it worked", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const token = `tok-${row.id}`;
    await setSessionRunner(row.id, hashToken(token));
    const runner = new PodRunner(row.id, token, opts.takes ?? true);
    const link = await runner.helloTo();
    const session = live.get(row.id)!;
    expect(await until(() => session.status === "idle", 3000)).toBe(true);
    const q = await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: row.id, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
    await answerDeferredQuestion(q.id, ["Yes"], null);
    return { todo, row, runner, link, session, q };
  }

  /** The hub restarts: its memory goes, inbox and all, and the runner's next hello is adopted by the next server. */
  async function restart(world: { row: { id: string }; link: RunnerLink; session: LiveSession }): Promise<void> {
    live.delete(world.row.id);
    (world.session as unknown as { status: string }).status = "ended";
    // Forgotten as a process's memory is, the store left as it stood.
    heldLinks<RunnerLink>().delete(world.row.id);
    expect(liveLink(world.row.id)).toBeUndefined();
  }

  const told = async (id: string) => (await getDeferredQuestion(id))!;
  const toldIn = async (id: string) =>
    ((await connection.db.prepare("SELECT told_in FROM deferred_questions WHERE id = ?").get(id)) as { told_in: string | null }).told_in;

  it("marks nothing heard by a request stored after the tell, and the tell heard at its frame (store lag)", async () => {
    const w = await adoptedDo();
    expect(await answerDelivery.deliverSittingAnswers(w.todo.id)).toBe(true);
    const [message] = await w.runner.take(w.link);
    const uuid = message.uuid!;
    expect(await toldIn(w.q.id)).toBe(uuid);
    // A request the CLI began before the words reached it, stored after the claim.
    await w.runner.send(w.link, REQUESTING);
    expect((await told(w.q.id)).heardAt).toBeNull();
    await w.runner.took(w.link, uuid);
    expect((await told(w.q.id)).heardAt).not.toBeNull();
  });

  it("marks nothing heard by a request begun while the words were in transit, only their frame", async () => {
    const w = await adoptedDo();
    expect(await answerDelivery.deliverSittingAnswers(w.todo.id)).toBe(true);
    // Received by the runner, held for a mend or in the CLI's stdin: a request goes out without them.
    const [message] = await w.runner.take(w.link);
    await w.runner.send(w.link, REQUESTING, { type: "assistant", message: { role: "assistant", content: [] } }, REQUESTING);
    expect((await told(w.q.id)).heardAt).toBeNull();
    // A repeated replay frames nothing twice.
    await w.runner.took(w.link, message.uuid!);
    await w.runner.took(w.link, message.uuid!);
    expect((await told(w.q.id)).heardAt).not.toBeNull();
    const frames = (await connection.db
      .prepare("SELECT count(*)::int AS n FROM session_events WHERE session_id = ? AND payload->>'subtype' = 'afk_taken'")
      .get(w.row.id)) as { n: number };
    expect(frames.n).toBe(1);
  });

  it("tells again, once, words a restart took from the inbox, which the adopted backlog's requests never mark heard", async () => {
    const w = await adoptedDo();
    expect(await answerDelivery.deliverSittingAnswers(w.todo.id)).toBe(true);
    const lostIn = await toldIn(w.q.id);
    expect(lostIn).not.toBeNull();
    // The server goes before the runner polls: the words were in its inbox alone.
    await restart(w);
    // The runner worked on through the outage, and its backlog is stored at the adoption.
    const link = await w.runner.helloTo();
    const session = live.get(w.row.id)!;
    expect(session).not.toBe(w.session);
    await w.runner.send(link, REQUESTING, { type: "assistant", message: { role: "assistant", content: [] } }, REQUESTING);
    expect((await told(w.q.id)).heardAt).toBeNull();
    // Told again, by the live path, under a new message.
    expect(await until(async () => (await told(w.q.id)).toldAt !== null && (await toldIn(w.q.id)) !== lostIn, 3000)).toBe(true);
    const [again] = await w.runner.take(link);
    expect(again.uuid).toBe(await toldIn(w.q.id));
    expect(JSON.stringify(again.message?.content)).toContain("Yes");
    await w.runner.took(link, again.uuid!);
    expect((await told(w.q.id)).heardAt).not.toBeNull();
    // Once: a later hello tells nothing again.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + RETELL_EVERY_MS.ms + RETELL_SETTLE_MS.ms });
    try {
      await w.runner.helloTo();
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      vi.useRealTimers();
    }
    expect((await told(w.q.id)).heardAt).not.toBeNull();
    expect(w.runner.inputs.filter((m) => JSON.stringify(m.message?.content).includes("Yes"))).toHaveLength(1);
  });

  it("tells nothing again that the runner received and its engine has yet to take, as Kiro's queued turn", async () => {
    const w = await adoptedDo();
    expect(await answerDelivery.deliverSittingAnswers(w.todo.id)).toBe(true);
    const [queued] = await w.runner.take(w.link);
    // Kiro is in a turn for an earlier prompt: its request is stored, without these words.
    await w.runner.send(w.link, REQUESTING);
    await restart(w);
    const link = await w.runner.helloTo();
    expect(w.runner.hello().received).toEqual([queued.uuid]);
    await new Promise((r) => setTimeout(r, 100));
    expect(await toldIn(w.q.id)).toBe(queued.uuid);
    expect(await w.runner.take(link)).toEqual([]);
    // The turn ends; the next takes the queued words.
    await w.runner.send(link, REQUESTING);
    expect((await told(w.q.id)).heardAt).toBeNull();
    await w.runner.took(link, queued.uuid!);
    expect((await told(w.q.id)).heardAt).not.toBeNull();
  });

  it("keeps the time rule for a runner from before, which says nothing of what its engine takes", async () => {
    const w = await adoptedDo({ takes: false });
    expect(await answerDelivery.deliverSittingAnswers(w.todo.id)).toBe(true);
    const [message] = await w.runner.take(w.link);
    expect(message.uuid).toBeUndefined();
    expect(await toldIn(w.q.id)).toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    await w.runner.send(w.link, REQUESTING);
    expect((await told(w.q.id)).heardAt).not.toBeNull();
  });
});
