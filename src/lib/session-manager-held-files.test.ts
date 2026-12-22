/**
 * A person's message carrying a file other than an image, sent while the
 * agent's turn runs, held for that turn's end (AFK-13833): Claude Code builds
 * a message queued mid-turn from its text and image blocks alone, so a
 * document sent then never reached the model.
 *
 * One of the session manager's test files (AFK-3334). The scripted CLI and
 * the rest of their shared world live in session-manager-testing.ts, which
 * also says why each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { deliverHeld, HELD_RETRY, sweepHeld } from "@/lib/held-delivery";
import { DoRefused } from "@/lib/reach-run";
import { KillSwitchRefused } from "@/lib/kill-switch-refused";
import { retellUnreceived } from "@/lib/retell-unreceived";
import { HELD_REFUSALS } from "@/lib/held-line";
import { claimHeld, holdMessage, sessionsHolding, untellUnheardHeld, untoldHeldOf } from "@/lib/store/bound/held-messages";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { Transcript } from "@/lib/transcript";
import type { SessionQuery } from "@/lib/session-runner";
import { initMessage, makeSession, payloads, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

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

const sam = { id: "p-sam", name: "Sam Okafor" };
const PDF = { name: "report.pdf", mediaType: "application/pdf", data: Buffer.from("%PDF-1.4 the phrase only the PDF holds").toString("base64") };
const NOTES = { name: "notes.txt", mediaType: "text/plain", data: Buffer.from("a text file's words").toString("base64") };
const PNG = { name: "shot.png", mediaType: "image/png", data: Buffer.from("png bytes").toString("base64") };
/** A deck as the message route hands it on (AFK-14763): its text read at send, beside bytes no reader could read again, an OLE file's. */
const LOCKED = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]).toString("base64");
const DECK = { name: "deck.pptx", mediaType: "", data: LOCKED, text: "## Slide 1\n\nWords read at send" };

const typesOf = (blocks: unknown[]) => blocks.map((b) => (b as { type: string }).type);
const textsOf = (blocks: unknown[]) => blocks.filter((b) => (b as { type: string }).type === "text").map((b) => (b as { text: string }).text);

/** A session mid-turn on its first prompt. */
async function midTurn(cli = new ScriptedCli()) {
  const { id, session } = await makeSession(cli);
  await session.start({ text: "go", speaker: sam });
  cli.push(initMessage("cli-1"));
  expect(await until(() => session.status === "running" && cli.contents.length === 1)).toBe(true);
  return { cli, id, session };
}

/** The transcript as a viewer folds it. */
async function folded(id: string) {
  const { listSessionEvents } = await import("@/lib/store/bound/sessions");
  const t = new Transcript();
  for (const e of await listSessionEvents(id)) t.apply(e);
  return t.items.filter((i) => i.kind === "user");
}

describe("a file sent mid-turn (AFK-13833)", () => {
  it("is held, and goes as a turn of its own when the turn ends, words and files together", async () => {
    const { cli, id, session } = await midTurn();
    await session.sendUserMessage("Read this", [PDF, NOTES], sam);
    // Nothing reached the CLI while its turn ran.
    expect(cli.contents).toHaveLength(1);
    expect((await payloads(id, "user_input"))[1]).toMatchObject({ text: "Read this", held: true, person: sam });
    expect((await folded(id))[1].held?.state).toEqual({ state: "waiting" });
    cli.push(resultMessage());
    expect(await until(() => cli.contents.length === 2)).toBe(true);
    const [held] = cli.contents.slice(1);
    expect({ types: typesOf(held), texts: textsOf(held) }).toMatchObject({
      types: ["document", "document", "text", "text"],
      texts: ['<afk-message from="Sam Okafor">\nRead this\n</afk-message>', expect.stringMatching(/^\(written at \d\d:\d\d UTC, sent when your turn ended\)$/)],
    });
    const row = (await folded(id))[1].held!;
    expect({ sent: await payloads(id, "held_sent"), state: row.state, untold: await untoldHeldOf(id) }).toEqual({ sent: [{ seqs: [row.seq], how: "turn" }], state: { state: "sent", how: "turn" }, untold: [] });
    // It opened the next turn, a person's.
    expect({ status: session.status, person: session.turn.person }).toEqual({ status: "running", person: sam });
  });

  it("holds a Word, Excel or PowerPoint file as a PDF, names it in the held line, and sends the text read at send when the turn ends (AFK-14763)", async () => {
    const { cli, id, session } = await midTurn();
    await session.sendUserMessage("What does it say?", [DECK], sam);
    expect(cli.contents).toHaveLength(1);
    expect((await folded(id))[1].held?.names).toEqual(["deck.pptx"]);
    cli.push(resultMessage());
    expect(await until(() => cli.contents.length === 2)).toBe(true);
    // The bytes are locked, so a read at the turn's end would have refused: the text is the one stored at send.
    expect(cli.contents[1][0]).toEqual({ type: "document", source: { type: "text", media_type: "text/plain", data: DECK.text }, title: "deck.pptx" });
  });

  it("leaves text alone, and text with images, which go in mid-turn as before", async () => {
    const { cli, id, session } = await midTurn();
    await session.sendUserMessage("just words", [], sam);
    await session.sendUserMessage("and a picture", [PNG], sam);
    expect(cli.contents).toHaveLength(3);
    expect(typesOf(cli.contents[2])).toEqual(["image", "text"]);
    expect((await payloads(id, "user_input")).some((p) => p.held)).toBe(false);
    expect(await untoldHeldOf(id)).toEqual([]);
  });

  it("goes in at once to an idle session", async () => {
    const { cli, id, session } = await midTurn();
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    await session.sendUserMessage("Read this", [PDF], sam);
    expect(cli.contents).toHaveLength(2);
    expect(typesOf(cli.contents[1])).toEqual(["document", "text"]);
    expect(await untoldHeldOf(id)).toEqual([]);
  });

  it("is held when typed behind a first prompt the CLI has not yet ended", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await session.start({ text: "go", speaker: sam });
    // The first prompt is said; the second message would be queued behind it.
    await session.sendUserMessage("Read this", [PDF], sam);
    expect(cli.contents).toHaveLength(1);
    expect(await untoldHeldOf(id)).toHaveLength(1);
    cli.push(initMessage("cli-1"));
    cli.push(resultMessage());
    expect(await until(() => cli.contents.length === 2)).toBe(true);
    expect(typesOf(cli.contents[1])).toEqual(["document", "text", "text"]);
  });

  it("goes ahead of what waited on the turn's end, so its documents open the next turn", async () => {
    const { cli, session } = await midTurn();
    await session.sendUserMessage("Read this", [PDF], sam);
    session.whenTurnEnds("a-later-word", async () => {
      await session.sendPlatformMessage("A routed answer" as never, { type: "questions_routed", payload: {} });
    });
    cli.push(resultMessage());
    expect(await until(() => cli.contents.length === 3)).toBe(true);
    expect(typesOf(cli.contents[1])[0]).toBe("document");
    expect(cli.prompts[2]).toContain("A routed answer");
  });

  it("waits out a session finishing, and is not sent into it", async () => {
    const { cli, id, session } = await midTurn();
    await session.sendUserMessage("Read this", [PDF], sam);
    session.finishing = true;
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(cli.contents).toHaveLength(1);
    expect(await untoldHeldOf(id)).toHaveLength(1);
  });
});

describe("a held message at a start (AFK-13833)", () => {
  /** A session whose last life ended holding `files`: a row and its `user_input`, as a hold leaves them. */
  async function holding(files: { name: string; mediaType: string; data: string; text?: string }[] = [PDF]) {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    const { addSessionAttachment } = await import("@/lib/store/bound/sessions");
    const refs = await Promise.all(files.map((f) => addSessionAttachment(id, { name: f.name, mediaType: f.mediaType, bytes: Buffer.from(f.data, "base64"), ...(f.text ? { text: f.text } : {}) })));
    const typed = await appendSessionEvent(id, "user_input", { text: "Read this", attachments: refs, person: sam, held: true });
    await holdMessage(id, typed.seq);
    return { cli, id, session, seq: typed.seq };
  }

  it("rides in the first message the process takes, after the revive's own words", async () => {
    const { cli, id, session } = await holding();
    await session.start({ text: "carry on", speaker: sam });
    expect(await until(() => cli.contents.length === 1)).toBe(true);
    expect({ types: typesOf(cli.contents[0]), texts: textsOf(cli.contents[0]) }).toMatchObject({
      types: ["text", "document", "text", "text"],
      texts: [expect.stringContaining("carry on"), expect.stringContaining("Read this"), expect.stringMatching(/sent as this session started\)$/)],
    });
    expect((await folded(id))[0].held?.state).toEqual({ state: "sent", how: "start" });
  });

  it("sends a held Office file's stored text at a revive, never reading its bytes again (AFK-14763)", async () => {
    const { cli, session } = await holding([DECK]);
    await session.start({ text: "", speaker: sam });
    expect(await until(() => cli.contents.length === 1)).toBe(true);
    expect(cli.contents[0][0]).toEqual({ type: "document", source: { type: "text", media_type: "text/plain", data: DECK.text }, title: "deck.pptx" });
  });

  it("reads a PDF and a text file stored before the text column as it did, their blocks from their bytes (AFK-14763)", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    const { connection } = await import("@/lib/store/bound/connection");
    // As the release before writes a row: no text column named.
    const refs = [];
    for (const [n, f] of [PDF, NOTES].entries()) {
      const bytes = Buffer.from(f.data, "base64");
      await connection.db.prepare("INSERT INTO session_attachments (id, session_id, name, media_type, size, bytes) VALUES (?, ?, ?, ?, ?, ?)").run(`old-${id}-${n}`, id, f.name, f.mediaType, bytes.length, bytes);
      refs.push({ id: `old-${id}-${n}`, name: f.name, mediaType: f.mediaType, size: bytes.length });
    }
    const typed = await appendSessionEvent(id, "user_input", { text: "Read this", attachments: refs, person: sam, held: true });
    await holdMessage(id, typed.seq);
    await session.start({ text: "", speaker: sam });
    expect(await until(() => cli.contents.length === 1)).toBe(true);
    const { attachmentBlock } = await import("@/lib/attachments");
    expect(cli.contents[0].slice(0, 2)).toEqual([attachmentBlock(PDF), attachmentBlock(NOTES)]);
  });

  it("is the first message of a revive that has no words of its own", async () => {
    const { cli, id, session } = await holding();
    await session.start({ text: "", speaker: sam });
    expect(await until(() => cli.contents.length === 1)).toBe(true);
    expect(typesOf(cli.contents[0])).toEqual(["document", "text", "text"]);
    expect(session.status).toBe("starting");
    expect(await untoldHeldOf(id)).toEqual([]);
  });

  it("is told again where the life it went to was lost before it was heard", async () => {
    const { cli, id, session } = await holding();
    await claimHeld(id, "an earlier life", null);
    // The earlier life's claim, unheard, is put back by this start.
    await session.start({ text: "", speaker: sam });
    expect(await until(() => cli.contents.length === 1)).toBe(true);
    expect(typesOf(cli.contents[0])[0]).toBe("document");
    expect(await untoldHeldOf(id)).toEqual([]);
  });

  it("counts its revive's tries from none again once a start comes up", async () => {
    const { cli, id, session } = await holding();
    await setSessionCliId(id, "cli-0");
    const failing = { revive: async () => { throw new Error("every account in its pool is held"); } };
    await deliverHeld(id, failing);
    await deliverHeld(id, failing);
    await session.start({ text: "", speaker: sam });
    cli.push(initMessage("cli-1"));
    expect(await until(() => cli.contents.length === 1 && session.startSettled)).toBe(true);
    const due = async (now: number) => (await sessionsHolding(new Date(now + 60_000).toISOString(), new Date(now).toISOString())).includes(id);
    // The reset clears the next try's hold, so the message is due at once.
    expect(await until(async () => await due(Date.now()))).toBe(true);
    // Lost before the engine marked it heard, then a revive fails again: the gap is the first, not the third.
    await untellUnheardHeld(id);
    await deliverHeld(id, failing);
    expect([await due(Date.now()), await due(Date.now() + HELD_RETRY.first + 1_000)]).toEqual([false, true]);
  });

  it("goes back untold where the start fails", async () => {
    const { id } = await holding();
    const failing = new LiveSession(id, async () => testSpec(), {
      query: (() => {
        throw new Error("no room in the cell");
      }) as unknown as (p: { prompt: AsyncIterable<SDKUserMessage> }) => SessionQuery,
    });
    await failing.start({ text: "", speaker: sam });
    expect(await until(async () => (await untoldHeldOf(id)).length === 1)).toBe(true);
    // A failed start is a failed try: the sweep's next waits.
    const due = async (now: number) => (await sessionsHolding(new Date(now + 60_000).toISOString(), new Date(now).toISOString())).includes(id);
    expect(await until(async () => !(await due(Date.now())))).toBe(true);
    expect(await due(Date.now() + HELD_RETRY.first + 1_000)).toBe(true);
  });
});

describe("a held message whose session isn't taking a turn here (AFK-13833)", () => {
  async function ended(attach: { altitude: "product" | "todo"; id: string }, cliId: string | null = "cli-1") {
    const record = await createSession(attach.altitude, attach.id, "ended", attach.altitude === "todo" ? "do" : undefined);
    if (cliId) await setSessionCliId(record.id, cliId);
    const typed = await appendSessionEvent(record.id, "user_input", { text: "Read this", attachments: [{ id: "a", name: "report.pdf", mediaType: "application/pdf", size: 9 }], person: sam, held: true });
    await holdMessage(record.id, typed.seq);
    return record.id;
  }

  it("revives the session for it, as a person's message would, its line saying so first", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const id = await ended({ altitude: "product", id: product.id });
    const revive = vi.fn(async () => {});
    expect(await deliverHeld(id, { revive })).toBe(true);
    expect(revive).toHaveBeenCalledWith(id, sam);
    expect((await folded(id))[0].held?.state).toEqual({ state: "carried" });
  });

  it("puts back what a lost runner was told and never heard, then revives for it", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const id = await ended({ altitude: "product", id: product.id });
    await claimHeld(id, id, null);
    const revive = vi.fn(async () => {});
    expect(await deliverHeld(id, { revive })).toBe(true);
    expect(revive).toHaveBeenCalledTimes(1);
    expect(await untoldHeldOf(id)).toHaveLength(1);
  });

  it("is refused where its todo is closed, or there is no conversation, and never revives", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const todo = await createTodo(product.id, "Closed", BY_HUMAN);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const closed = await ended({ altitude: "todo", id: todo.id });
    const unresumable = await ended({ altitude: "product", id: product.id }, null);
    const revive = vi.fn(async () => {});
    expect([await deliverHeld(closed, { revive }), await deliverHeld(unresumable, { revive })]).toEqual([true, true]);
    expect(revive).not.toHaveBeenCalled();
    const states = [(await folded(closed))[0].held?.state, (await folded(unresumable))[0].held?.state];
    expect(states).toEqual([{ state: "refused", reason: HELD_REFUSALS.closed }, { state: "refused", reason: HELD_REFUSALS.noConversation }]);
    expect(await untoldHeldOf(closed)).toEqual([]);
  });

  it("is sent by the sweep to a session idle here, as after a restart whose turn end this server never armed", async () => {
    const { cli, id, session } = await midTurn();
    liveSessions.set(session);
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    // Held by a server before this one, whose turn-end memory went with it.
    const typed = await appendSessionEvent(id, "user_input", { text: "Read this", attachments: [], person: sam, held: true });
    await holdMessage(id, typed.seq);
    const revive = vi.fn(async () => {});
    expect(await sweepHeld({ settled: () => true, revive }, Date.now() + 60_000)).toContain(id);
    expect(cli.contents).toHaveLength(2);
    expect(revive).not.toHaveBeenCalledWith(id, sam);
    liveSessions.live.delete(id);
  });

  it("goes again where an adopted runner never received the message it went in", async () => {
    const { cli, id, session } = await midTurn();
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    const typed = await appendSessionEvent(id, "user_input", { text: "Read this", attachments: [], person: sam, held: true });
    await holdMessage(id, typed.seq);
    // Told by the server before, in a message its runner never named as received.
    await claimHeld(id, id, "6f1d2c1e-8f0a-4d7e-9b51-0c2f6a8e1d37");
    await new Promise((r) => setTimeout(r, 5));
    const tell = vi.fn(async () => {});
    const link = { takes: true, received: [], inFlight: null } as unknown as Parameters<typeof retellUnreceived>[1];
    expect(await retellUnreceived(session, link, new Date(), tell)).toBe(1);
    expect(cli.contents).toHaveLength(2);
    expect(tell).not.toHaveBeenCalled();
  });

  it("waits longer after each revive that fails, its line written once", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const id = await ended({ altitude: "product", id: product.id });
    const revive = vi.fn(async (_session: string) => {
      throw new Error("every account in its pool is held");
    });
    expect(await deliverHeld(id, { revive })).toBe(true);
    const at = Date.now() + 1_000;
    // Held off a minute after the first failure, then two after the second (each counted from the failure, now).
    expect(await sweepHeld({ settled: () => true, revive }, at + 30_000)).not.toContain(id);
    expect(await sweepHeld({ settled: () => true, revive }, at + HELD_RETRY.first)).toContain(id);
    expect(await sweepHeld({ settled: () => true, revive }, at + 1.5 * HELD_RETRY.first)).not.toContain(id);
    expect(await sweepHeld({ settled: () => true, revive }, at + 2 * HELD_RETRY.first + 1_000)).toContain(id);
    expect(revive.mock.calls.filter(([s]) => s === id)).toHaveLength(3);
    expect({ carried: await payloads(id, "held_carried"), state: (await folded(id))[0].held?.state }).toEqual({ carried: [{ seqs: [expect.any(Number)] }], state: { state: "carried" } });
  });

  it("is refused once its revives have failed as often as the bound allows", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const id = await ended({ altitude: "product", id: product.id });
    const revive = vi.fn(async () => {
      throw new Error("every account in its pool is held");
    });
    for (let i = 0; i < HELD_RETRY.tries; i++) await deliverHeld(id, { revive });
    expect((await folded(id))[0].held?.state).toEqual({ state: "refused", reason: `afk tried ${HELD_RETRY.tries} times to start the session again and couldn't: every account in its pool is held` });
    expect(await deliverHeld(id, { revive })).toBe(false);
    expect(await untoldHeldOf(id)).toEqual([]);
  });

  it("counts no try while a kill switch holds it, and is refused at once where its start never can come", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const switched = await ended({ altitude: "product", id: product.id });
    for (let i = 0; i < HELD_RETRY.tries; i++) await deliverHeld(switched, { revive: async () => { throw new KillSwitchRefused("afk's kill switch is on"); } });
    expect((await folded(switched))[0].held?.state).toEqual({ state: "carried" });
    const taken = await ended({ altitude: "product", id: product.id });
    await deliverHeld(taken, { revive: async () => { throw new DoRefused("AFK-1 already has a live Do"); } });
    expect((await folded(taken))[0].held?.state).toEqual({ state: "refused", reason: "the session can't be started again: AFK-1 already has a live Do" });
  });

  it("is left by the sweep while a restart's runners are still coming back", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const id = await ended({ altitude: "product", id: product.id });
    const revive = vi.fn(async () => {});
    expect(await sweepHeld({ settled: () => false, revive }, Date.now() + 60_000)).toEqual([]);
    expect(revive).not.toHaveBeenCalled();
    expect(await untoldHeldOf(id)).toHaveLength(1);
  });
});
