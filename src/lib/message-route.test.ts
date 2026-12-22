import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as postMessage } from "@/app/api/sessions/[id]/message/route";
import { LiveSession } from "./live-session";
import { createDeck, getDeck, joinAssembly, settleAssemblyOnRest } from "./store/bound/decks";
import { createProduct } from "./store/bound/products";
import { createSession, getSessionAttachment, listSessionEvents, mintSessionRef, setSessionCliId } from "./store/bound/sessions";
import { connection } from "./store/bound/connection";
import { countStatements } from "./store/connection";
import type { Driver } from "./store/driver-types";
import { ScriptedCli, running, testSpec, until } from "./session-manager-testing";

vi.mock("@/lib/push", () => ({
  notifySessionWaiting: vi.fn(),
  notifySessionBlocked: vi.fn(),
}));

/**
 * A person's message to a session waits its turn behind no other
 * transaction (AFK-8224): the deck join is one guarded statement, and a
 * revive mints a ref in a transaction only for a row that can take one.
 *
 * PGlite runs every statement one at a time on one connection, so the suite
 * proves the shape, the statements a post sends; the waiting itself, and the
 * join and the settle meeting on one row, are proved on a real Postgres
 * (`AFK_TEST_STORE=postgres`), below.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
/** The board's transaction lock (`TRANSACTIONS` in store/connection.ts). */
const TRANSACTIONS = 0x61666b74;
const transactional = (statements: string[]) => statements.filter((t) => /^(BEGIN|SAVEPOINT)$|pg_advisory_xact_lock\(\$1\)/.test(t));

/** The manager's live map, which its own tests register a scripted session in. */
const liveMap = () => (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
const started: LiveSession[] = [];

afterEach(async () => {
  for (const s of started.splice(0)) {
    liveMap().delete(s.id);
    await s.endByHand().catch(() => {});
  }
});

/** A live exploration, mid-turn on a scripted CLI, as the action budgets make one. */
async function liveExploration(productId?: string) {
  const product = productId ?? (await createProduct(`Spoken to ${Math.random()}`)).id;
  const row = await createSession("product", product, "Spoken to");
  await setSessionCliId(row.id, `cli-${row.id}`);
  const cli = new ScriptedCli();
  const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
  liveMap().set(row.id, session);
  started.push(session);
  await running(cli, session);
  return { id: row.id, product, session };
}

const post = (id: string, text: string) =>
  postMessage(new Request(`http://x/api/sessions/${id}/message`, { method: "POST", body: JSON.stringify({ text }) }), {
    params: Promise.resolve({ id }),
  });

const said = async (id: string, text: string) =>
  (await listSessionEvents(id)).some((e) => e.type === "user_input" && JSON.stringify(e.payload).includes(text));

describe("a person's message to a live session", () => {
  it("opens no store transaction where the session assembles no deck", async () => {
    const { id } = await liveExploration();
    const r = await countStatements(() => post(id, "Carry on."));
    expect(r.value.status).toBe(200);
    expect(transactional(r.statements)).toEqual([]);
    expect(await said(id, "Carry on.")).toBe(true);
  });

  it("stamps the deck it assembles joined once, in one statement, and posts the join line once (AFK-448)", async () => {
    const { id, product } = await liveExploration();
    const deck = await createDeck(product, { sessionId: id });
    const first = await countStatements(() => post(id, "I'm here."));
    expect(transactional(first.statements)).toEqual([]);
    expect((await getDeck(deck.id))!.joinedAt).not.toBeNull();
    await post(id, "Still here.");
    const joins = (await listSessionEvents(id)).filter((e) => e.type === "demo_joined");
    expect(joins).toHaveLength(1);
  });
});

describe("a person's message carrying Word, Excel or PowerPoint files (AFK-14763)", () => {
  const fixture = (name: string) => readFileSync(path.join(__dirname, "connections", "wiki-fixtures", name)).toString("base64");
  const postFiles = (id: string, text: string, files: string[]) =>
    postMessage(new Request(`http://x/api/sessions/${id}/message`, { method: "POST", body: JSON.stringify({ text, attachments: files.map((name) => ({ name, mediaType: "", data: fixture(name) })) }) }), {
      params: Promise.resolve({ id }),
    });

  it("reads each file's text before the message goes, and keeps it beside the bytes the sent chip serves", async () => {
    const { id } = await liveExploration();
    const res = await postFiles(id, "What does each say?", ["brief.docx", "budget.xlsx", "deck.pptx"]);
    expect(res.status).toBe(200);
    const typed = (await listSessionEvents(id)).find((e) => e.type === "user_input" && JSON.stringify(e.payload).includes("What does each say?"))!;
    const refs = (typed.payload as { attachments: { id: string; name: string }[] }).attachments;
    const stored = await Promise.all(refs.map(async (r) => (await getSessionAttachment(id, r.id))!));
    expect(stored.map((f) => ({ name: f.name, bytes: f.bytes.toString("base64") === fixture(f.name), start: f.text?.split("\n")[0] }))).toEqual([
      { name: "brief.docx", bytes: true, start: "Spring launch brief" },
      { name: "budget.xlsx", bytes: true, start: "## Budget" },
      { name: "deck.pptx", bytes: true, start: "## Slide 1" },
    ]);
  });

  it("refuses the whole send in the reader's words where one file can't be read, and says nothing", async () => {
    const { id } = await liveExploration();
    const res = await postFiles(id, "And this one?", ["brief.docx", "plan.docx"]);
    expect({ status: res.status, body: await res.json(), said: await said(id, "And this one?") }).toEqual({
      status: 422,
      body: { error: "afk couldn't read plan.docx: it is locked with a password." },
      said: false,
    });
  });
});

describe("a revive's ref (AFK-177)", () => {
  it("opens no transaction for a row that holds its ref, nor for one that can't take one", async () => {
    const product = await createProduct(`Refs ${Math.random()}`);
    const held = await createSession("product", product.id, "Holds its ref");
    expect(held.ref).not.toBeNull();
    const r = await countStatements(() => mintSessionRef(held.id));
    expect(r.value).toBe(held.ref);
    expect(transactional(r.statements)).toEqual([]);

    const todoRow = await createSession("todo", "a-todo", "A Do");
    const t = await countStatements(() => mintSessionRef(todoRow.id));
    expect(t.value).toBeNull();
    expect(transactional(t.statements)).toEqual([]);
  });

  it("mints one for a row born before refs, in a transaction, and never overwrites it", async () => {
    const product = await createProduct(`Refs ${Math.random()}`);
    const row = await createSession("product", product.id, "Born before refs");
    await connection.db.prepare("UPDATE sessions SET ref = NULL WHERE id = ?").run(row.id);
    const r = await countStatements(() => mintSessionRef(row.id));
    expect(r.value).not.toBeNull();
    expect(transactional(r.statements).length).toBeGreaterThan(0);
    expect(await mintSessionRef(row.id)).toBe(r.value);
  });
});

describe.runIf(realPostgres)("a message and a deck's settle on a real Postgres", () => {
  const driver = () => connection.db.driver;
  /** A store call left in flight while the test holds what it waits on, and awaited once that frees. */
  const inFlight = <T,>(call: () => Promise<T>): Promise<T> => call();

  /**
   * Until another connection is seen waiting for the row this transaction
   * holds, read from the holding transaction itself, since the store may
   * have no other connection free while the waiter holds one. A row lock is
   * waited on as the holder's transaction id; `query` can still show the
   * waiter's statement before, so it is not read.
   */
  async function waitingOnRow(tx: Driver): Promise<boolean> {
    return until(async () => {
      const r = await tx.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND wait_event_type = 'Lock' AND wait_event = 'transactionid' LIMIT 1`,
        [],
      );
      return r.rows.length > 0;
    }, 5_000);
  }

  it("answers a message, its words on the transcript, while another transaction holds the board's lock", async () => {
    const { id } = await liveExploration();
    let answered = false;
    await (await driver()).begin(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [TRANSACTIONS]);
      const res = post(id, "While the board writes.");
      void res.then(() => (answered = true));
      expect(await until(() => answered, 3_000)).toBe(true);
      expect((await res).status).toBe(200);
    });
    expect(await said(id, "While the board writes.")).toBe(true);
  });

  it("leaves a deck unsettled where a join lands while a rest's settle waits at its failing write", async () => {
    const product = await createProduct(`Settle ${Math.random()}`);
    const session = await createSession("product", product.id, "Assembling", "product_manager");
    const deck = await createDeck(product.id, { sessionId: session.id });
    let settle: Promise<unknown> | null = null;
    await (await driver()).begin(async (tx) => {
      await tx.query("SELECT id FROM demo_decks WHERE id = $1 FOR UPDATE", [deck.id]);
      settle = inFlight(() => settleAssemblyOnRest(session.id, "needs_you"));
      expect(await waitingOnRow(tx)).toBe(true);
      await tx.query("UPDATE demo_decks SET joined_at = statement_timestamp() WHERE id = $1", [deck.id]);
    });
    expect(await settle).toBeNull();
    const after = (await getDeck(deck.id))!;
    expect(after.joinedAt).not.toBeNull();
    expect(after.assemblyFailedAt).toBeNull();
  });

  it("stamps no join on a deck that settles while the join waits for its row", async () => {
    const product = await createProduct(`Join ${Math.random()}`);
    const session = await createSession("product", product.id, "Assembling", "product_manager");
    const deck = await createDeck(product.id, { sessionId: session.id });
    let join: Promise<unknown> | null = null;
    await (await driver()).begin(async (tx) => {
      await tx.query("SELECT id FROM demo_decks WHERE id = $1 FOR UPDATE", [deck.id]);
      join = inFlight(() => joinAssembly(session.id));
      expect(await waitingOnRow(tx)).toBe(true);
      await tx.query("UPDATE demo_decks SET assembled_at = statement_timestamp() WHERE id = $1", [deck.id]);
    });
    expect(await join).toBeNull();
    const after = (await getDeck(deck.id))!;
    expect(after.assembledAt).not.toBeNull();
    expect(after.joinedAt).toBeNull();
  });
});
