import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/todos/[id]/sessions/route";
import { BY_HUMAN } from "./domain/todos";
import { LiveSession } from "./live-session";
import { liveSessions } from "./live-sessions";
import { withRequestNote } from "./request-note";
import { sessionManager } from "./session-manager";
import { initMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";
import { connection } from "./store/bound/connection";
import { createProduct, getTodo } from "./store/bound/products";
import { getSession, listSessionsFor } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { countStatements } from "./store/connection";
// The session factories (AFK-5214), wired as the server's take-over wires them.
import "./session-wire";

/**
 * A person's Start (AFK-5394): what the press waits on before it answers.
 * Every store transaction takes the board's one transaction lock, so a
 * transaction in the press waits its turn behind whatever the board writes
 * in that moment. The press runs none: the Do's claim is one statement, and
 * the lane its start takes is recorded behind the answer.
 */

/** Where `laneAtStart` ran: the request's note and the count it saw (Verification standard 2.44). */
const lanes = vi.hoisted(() => ({ seen: [] as { note: unknown; counted: boolean }[] }));
vi.mock("./order-read", async (real) => {
  const mod = await real<typeof import("./order-read")>();
  const { requestNote } = await import("./request-note");
  const { inCountedCall } = await import("./store/connection");
  return {
    ...mod,
    laneAtStart: async (...args: Parameters<typeof mod.laneAtStart>) => {
      lanes.seen.push({ note: requestNote(), counted: inCountedCall() });
      return await mod.laneAtStart(...args);
    },
  };
});

/** A transaction's statements, or the lock that orders transactions across processes. */
const transactional = (statements: string[]) => statements.filter((t) => /^(BEGIN|SAVEPOINT)$|^SELECT pg_advisory_xact_lock\(\$1\)$/.test(t));

let n = 0;
/** Held spawns wait on this; null spawns at once. */
let gate: Promise<void> | null = null;
/** Whether a spawn throws once the gate opens, as an unreadable account token does. */
let spawnFails = false;
const realFactory = sessionManager.liveSession;

beforeEach(() => {
  gate = null;
  spawnFails = false;
  lanes.seen = [];
  sessionManager.liveSession = (id) => {
    const cli = new ScriptedCli();
    return new LiveSession(id, async () => testSpec(), {
      query: async (params) => {
        if (gate) await gate;
        if (spawnFails) throw new Error("Personal's Claude token could not be read from /x (EACCES).");
        const q = cli.fn(params);
        cli.push(initMessage(`cli-${id}`));
        return q;
      },
    });
  };
});

afterEach(async () => {
  for (const s of liveSessions.listLive()) await liveSessions.get(s.id)?.endByHand();
  sessionManager.liveSession = realFactory;
});

async function aTodo() {
  const product = await createProduct(`Start press ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  return await createTodo(product.id, "Pressed Start", BY_HUMAN);
}

/** The lane a session's start took, as the pace reads it (AFK-2245). */
async function laneOf(id: string): Promise<string | null> {
  return ((await connection.db.prepare("SELECT lane FROM sessions WHERE id = ?").get(id)) as { lane: string | null }).lane;
}

/** Press Start on `ref`, as the pane does. */
async function press(ref: string): Promise<Response> {
  const req = new Request(`http://x/api/todos/${ref}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "do" }),
  });
  return await POST(req, { params: Promise.resolve({ id: ref }) });
}

describe("a person's Start", () => {
  it("runs no store transaction before it answers, so it waits no turn behind the board's", async () => {
    // One press first, warm: a board's first knows the Mac's person for good, in a transaction of its own.
    expect((await press((await aTodo()).ref)).status).toBe(201);
    const todo = await aTodo();
    const pressed = await countStatements(() => press(todo.ref));
    expect(pressed.value.status).toBe(201);
    expect(transactional(pressed.statements)).toEqual([]);
    // The claim, in one statement.
    expect(pressed.statements.filter((t) => /INSERT INTO do_claims/.test(t))).toHaveLength(1);
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
  });

  it("records the lane its start takes outside the press's note and count (Verification standard 2.44)", async () => {
    const todo = await aTodo();
    const note = { id: "door-0123456789", statements: 0, bytes: null };
    const pressed = await withRequestNote(note, () => countStatements(() => press(todo.ref)));
    const { id } = (await pressed.value.json()) as { id: string };
    expect(await until(async () => lanes.seen.length === 1 && (await laneOf(id)) !== null)).toBe(true);
    expect(lanes.seen).toEqual([{ note: undefined, counted: false }]);
    expect(pressed.statements.some((t) => /UPDATE sessions SET lane/.test(t))).toBe(false);
    expect(await laneOf(id)).toBe("upkeep");
  });

  it("shows a start that fails after the press has answered on the session and the card", async () => {
    const todo = await aTodo();
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    spawnFails = true;
    const pressed = await press(todo.ref);
    expect(pressed.status).toBe(201);
    const { id } = (await pressed.json()) as { id: string };
    // Answered while the process had not yet tried to come up.
    expect((await getTodo(todo.id))!.startFailedAt).toBeNull();
    open();
    expect(await until(async () => (await getTodo(todo.id))!.startFailedAt !== null)).toBe(true);
    expect((await getSession(id))!.status).toBe("error");
    expect(await getTodo(todo.id)).toMatchObject({ onActivityAt: expect.any(String), startFailures: 1 });
    expect((await getTodo(todo.id))!.startFailedWhy).toMatch(/^didn't start · .*EACCES/);
  });
});

/**
 * PGlite runs the suite on one connection, so a transaction the test holds
 * holds every statement behind it, on main and here alike (Verification
 * standard 1.2.16): the press's wait for the lock is forced on a real
 * Postgres (`AFK_TEST_STORE=postgres`), where the checks never run it.
 */
describe.runIf(process.env.AFK_TEST_STORE === "postgres")("a person's Start while another transaction holds the lock, on a real Postgres", () => {
  it("answers while the lock is held, and its todo is on Activity with its Do made", async () => {
    const todo = await aTodo();
    let free!: () => void;
    const freed = new Promise<void>((r) => (free = r));
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    // Another transaction, in this process and so holding its turn, and holding the lock across processes.
    const held = connection.db.transaction(async () => {
      await connection.db.prepare("SELECT 1").get();
      locked();
      await freed;
    })();
    await holding;
    let answered: Response | null = null;
    const pressed = press(todo.ref).then((r) => (answered = r));
    const answeredWhileHeld = await until(() => answered !== null, 3_000);
    free();
    await held;
    await pressed;
    expect(answeredWhileHeld).toBe(true);
    expect(answered!.status).toBe(201);
    const { id } = (await answered!.json()) as { id: string };
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
    expect((await listSessionsFor("todo", todo.id)).map((s) => s.id)).toEqual([id]);
  }, 20_000);
});
