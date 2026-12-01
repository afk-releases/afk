import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeNeeds } from "./needs";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { backendPid, untilBlocked } from "./test-lock-wait";
import { makeRules } from "../redaction";
import { BY_HUMAN, type AskField, type AskStep, type AskTick } from "../domain/todos";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * What a command printed on an ask's step (AFK-10868) sits in `ask_outputs`,
 * apart from the tick that marks it, and no output outlives its tick. A
 * tick and a rewrite of the steps each take the todo's row first
 * (`tickableAsk`'s and `setAskSteps`' FOR UPDATE), then decide which
 * outputs stand from the ticks they leave standing: so where one holds the
 * row while the other arrives, only Postgres's recheck once the lock is
 * free makes the second decide from what the first wrote.
 *
 * PGlite has one connection, so the two writes never overlap there; this
 * runs on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  const products = makeProducts(db, makeIdentity(db), () => false);
  return { db, products, needs: makeNeeds(db, products) };
}

const RULES = makeRules([]);
const YOU = { id: "person-you", name: "Ada Fixture" };
const LOG: AskField = { kind: "output", name: "LOG", label: "What it printed" };
const STEPS: AskStep[] = [{ text: "Save the script." }, { text: "Run it, and paste all it printed.", fields: [LOG] }];
/** The same steps rewritten from step 2: its words change, so its tick and its output go. */
const REWRITTEN: AskStep[] = [STEPS[0], { text: "Run it with --since 10:16, and paste all it printed.", fields: [LOG] }];

async function anAsk(store: ReturnType<typeof open>) {
  const product = await store.products.createProduct(`Outputs race ${Math.random()}`);
  const work = await store.products.createTodo(product.id, "Read the sample", BY_HUMAN);
  const { hold } = await store.needs.fileHold({
    productId: product.id,
    hold: "ask",
    title: "Read how the sample has run",
    body: "",
    action: null,
    check: null,
    working: { wall: "physical", platform: "a Mac", why: "a hand", tried: "none" },
    steps: STEPS,
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  return hold;
}

const outputsOf = async (store: ReturnType<typeof open>, id: string) =>
  (await (await store.db.driver).query("SELECT step, field FROM ask_outputs WHERE todo_id = $1", [id])).rows;

describe.runIf(realPostgres)("an ask's output and its tick on a real Postgres", () => {
  it("goes with the tick a rewrite clears, where the rewrite waited on the tick's lock", async () => {
    const store = open();
    const ask = await anAsk(store);
    const driver = await store.db.driver;
    let rewrite: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // A tick of step 2, mid-transaction: the todo's row locked, its tick and output written.
      const tick: AskTick = { step: 2, text: STEPS[1].text, by: YOU, at: new Date().toISOString(), fields: [LOG], answers: { LOG: "41 lines" } };
      await tx.query("UPDATE todos SET ask_ticks = $1 WHERE id = $2", [JSON.stringify([tick]), ask.id]);
      await tx.query("INSERT INTO ask_outputs (todo_id, step, field, text) VALUES ($1, 2, 'LOG', 'what it printed')", [ask.id]);
      rewrite = store.products.setAskSteps(ask.id, REWRITTEN);
      await untilBlocked(tx, await backendPid(tx), rewrite);
    });
    await rewrite;
    const after = (await store.products.getTodo(ask.id))!;
    expect(after.askTicks).toBeNull();
    expect(await outputsOf(store, ask.id)).toEqual([]);
  });

  it("is never written for a step a rewrite changed, where the tick waited on the rewrite's lock", async () => {
    const store = open();
    const ask = await anAsk(store);
    const driver = await store.db.driver;
    // Step 2 rewritten to take no output, mid-transaction, with the row locked.
    const plain: AskStep[] = [STEPS[0], { text: "Run it, and say whether it finished." }];
    let tick: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      await tx.query("UPDATE todos SET ask_steps = $1, ask_ticks = NULL WHERE id = $2", [JSON.stringify(plain), ask.id]);
      tick = store.products.tickAskStep(ask.id, { step: 2, done: true, answers: { LOG: "what it printed" } }, YOU, { rules: RULES });
      await untilBlocked(tx, await backendPid(tx), tick);
    });
    await tick;
    const after = (await store.products.getTodo(ask.id))!;
    expect(after.askTicks).toMatchObject([{ step: 2, text: plain[1].text }]);
    expect(after.askTicks![0].answers).toBeUndefined();
    expect(await outputsOf(store, ask.id)).toEqual([]);
  });
});
