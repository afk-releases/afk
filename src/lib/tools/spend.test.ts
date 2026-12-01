import { afterEach, describe, expect, it } from "vitest";
import { listAccounts } from "@/lib/store/bound/accounts";
import { createClient, listClients } from "@/lib/store/bound/clients";
import { epicsByIds } from "@/lib/store/bound/epics";
import { accountsWithReadings, latestReading, rateBooksOf, recordLimitReading, reportedWeeks } from "@/lib/store/bound/limit-readings";
import { createProduct, productsByIds, todosByIds } from "@/lib/store/bound/products";
import { createSession, sessionsByIds, setSessionVerifyKind } from "@/lib/store/bound/sessions";
import { accountsSpentAt, firstSpendAt, firstSpendAtOf, listSpend, recordClassifierSpend, recordSpend, spendLines } from "@/lib/store/bound/spend";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { Product } from "@/lib/domain/products";
import { readPools } from "../pool-read";
import { buildSpendScreen } from "../spend-screen";
import type { TextTool } from "../harness-tool";
import { MAX_WINDOW_DAYS, spendTools } from "./spend";

/**
 * read_spend (AFK-10241): a product's spend over a window by todo and by
 * kind, and one todo's by session and job, read from the ledger the Spend
 * screen reads. Turns fall at noon UTC inside one of the default account's
 * weeks, so the screen has the same window to show.
 */

const R1 = "2026-09-14T21:00:00.000Z";
const R2 = "2026-09-21T21:00:00.000Z";
const NOW = "2026-09-19T12:00:00.000Z";

const platformSlug = process.env.AFK_HISTORY_PLATFORM;
afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

let n = 0;

function reader(productId: string, sessionId: string) {
  const [tool] = spendTools({ productId, sessionId }, { spendLines, todosByIds, sessionsByIds, now: () => Date.parse(NOW) });
  return async (args: { product_id?: string; since?: string; until?: string; todo?: string }) => JSON.parse(await (tool as TextTool).run(args as never));
}

const turn = (sessionId: string, costUsd: number, at: string, todoId?: string) =>
  recordSpend({ source: "session", accountId: "default", sessionId, costUsd, at, ...(todoId ? { todoId } : {}) });

/** A week of a product's work, of every kind read_spend tells apart. */
async function aWeek(product: Product) {
  const big = await createTodo(product.id, "A big thing", BY_HUMAN);
  const small = await createTodo(product.id, "A small thing", BY_HUMAN);
  const doBig = await createSession("todo", big.id, "Do", "do");
  const doSmall = await createSession("todo", small.id, "Do", "do");
  const explore = await createSession("product", product.id, "Weigh the reports");
  const lead = await createSession("product", product.id, "tech_lead", "tech_lead");
  const pass = await createSession("product", product.id, "A codebase pass", "architecture");
  const plan = await createSession("product", product.id, "Verify", "verify");
  await setSessionVerifyKind(plan.id, "plan");
  await turn(doBig.id, 30, "2026-09-16T12:00:00.000Z");
  await turn(doBig.id, 5, "2026-09-17T12:00:00.000Z");
  await turn(doSmall.id, 2, "2026-09-16T12:00:00.000Z");
  // A role's turn spent on a todo is the todo's; one on none is the role's.
  await turn(lead.id, 1.5, "2026-09-17T12:00:00.000Z", big.id);
  await turn(lead.id, 4, "2026-09-17T13:00:00.000Z");
  await turn(explore.id, 10, "2026-09-17T12:00:00.000Z");
  await turn(pass.id, 3, "2026-09-18T12:00:00.000Z");
  await turn(plan.id, 0.5, "2026-09-18T12:00:00.000Z");
  await recordSpend({ source: "eval", accountId: "default", costUsd: 6, at: "2026-09-18T12:00:00.000Z", sessionId: doBig.id, todoId: big.id, productId: product.id, label: "suite" });
  await recordSpend({ source: "eval", accountId: "default", costUsd: 0.25, at: "2026-09-18T12:00:00.000Z", productId: product.id, label: "suite" });
  await recordClassifierSpend({ accountId: "default", classifier: "rest-verdict", model: "haiku", cumUsd: 0.75, productId: product.id, at: "2026-09-18T13:00:00.000Z" });
  // Outside the window: never counted.
  await turn(doBig.id, 100, "2026-09-10T12:00:00.000Z");
  return { big, small, doBig, doSmall, explore, lead, pass, plan };
}

async function aBoard() {
  const acme = await createClient(`Spend acme ${++n}`);
  const other = await createClient(`Spend other ${n}`);
  const mine = await createProduct(`Spend mine ${n}`, { clientId: acme.id });
  const theirs = await createProduct(`Spend theirs ${n}`, { clientId: other.id });
  const explorer = await createSession("product", mine.id, "An exploration");
  return { acme, mine, theirs, explorer };
}

describe("read_spend (AFK-10241)", () => {
  it("gives a product's window its total, each todo largest first, and the spend on no todo by kind", async () => {
    const { mine, explorer } = await aBoard();
    const w = await aWeek(mine);
    const read = reader(mine.id, explorer.id);
    const out = await read({ since: R1, until: R2 });
    expect(out).toMatchObject({ product: { id: mine.id }, since: R1, until: R2, accounts: 1, totalUsd: 63 });
    expect(out.todos).toEqual({
      usd: 44.5,
      count: 2,
      list: [
        { ref: w.big.ref, title: "A big thing", usd: 42.5, sessions: 2 },
        { ref: w.small.ref, title: "A small thing", usd: 2, sessions: 1 },
      ],
    });
    expect(out.noTodo).toEqual({
      usd: 18.5,
      explorations: { usd: 10, sessions: 1, list: [{ ref: w.explore.ref, title: "Weigh the reports", usd: 10 }] },
      roles: [{ role: "tech_lead", label: "Tech lead", usd: 4, sessions: 1 }],
      passes: { usd: 3, sessions: 1 },
      verifies: [{ kind: "plan", usd: 0.5, sessions: 1 }],
      evals: { usd: 0.25, calls: 1 },
      afkReadings: { usd: 0.75, calls: 1 },
    });
  });

  it("matches what the Spend screen shows for the same product and window", async () => {
    const { acme, mine, explorer } = await aBoard();
    await recordLimitReading({ accountId: "default", at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await recordLimitReading({ accountId: "default", at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.5 });
    await aWeek(mine);
    const screen = await buildSpendScreen(
      {
        reportedWeeks, rateBooksOf, latestReading, accountsWithReadings, spendLines, firstSpendAt, firstSpendAtOf, accountsSpentAt, listSpend, listAccounts,
        productsByIds, listClients, todosByIds, epicsByIds, sessionsByIds,
        pools: () => readPools(Date.parse(NOW)),
        hrefs: { todo: (_p, ref) => ref, epic: (_p, ref) => ref, exploration: (id) => id },
      },
      { accountId: "default", resetsAt: R2, now: NOW, scope: { kind: "product", name: mine.name, clientId: acme.id, productIds: [mine.id] } },
    );
    expect(screen.window).toMatchObject({ startsAt: R1, resetsAt: R2 });
    const out = await reader(mine.id, explorer.id)({ since: screen.window!.startsAt, until: screen.window!.resetsAt });
    expect(out.totalUsd).toBeCloseTo(screen.window!.totalUsd, 6);
    expect(out.todos.list.map((t: { ref: string; usd: number }) => [t.ref, t.usd])).toEqual(screen.todos.map((t) => [t.ref, t.usd]));
    expect(out.noTodo.explorations.usd + out.noTodo.roles[0].usd + out.noTodo.passes.usd + out.noTodo.verifies[0].usd).toBeCloseTo(screen.kinds.explorations.usd, 6);
  });

  it("gives one todo's spend by session and job", async () => {
    const { mine, explorer } = await aBoard();
    const w = await aWeek(mine);
    const out = await reader(mine.id, explorer.id)({ todo: w.big.ref, since: R1, until: R2 });
    expect(out).toMatchObject({ todo: { ref: w.big.ref, title: "A big thing" }, accounts: 1, totalUsd: 42.5 });
    expect(out.byJob).toEqual([
      { job: "do", usd: 35 },
      { job: "eval", usd: 6 },
      { job: "tech_lead", usd: 1.5 },
    ]);
    expect(out.sessions).toEqual([
      { session: w.doBig.id, title: "Do", job: "do", usd: 35 },
      { session: w.doBig.id, title: "Do", job: "eval", usd: 6, calls: 1 },
      { session: w.lead.id, ref: w.lead.ref, title: "tech_lead", job: "tech_lead", usd: 1.5 },
    ]);
    // Unbounded, its whole life: the turn before the window too.
    expect((await reader(mine.id, explorer.id)({ todo: w.big.ref })).totalUsd).toBe(142.5);
  });

  it("refuses a product, and a todo, the session doesn't reach", async () => {
    const { mine, theirs, explorer } = await aBoard();
    const w = await aWeek(theirs);
    const read = reader(mine.id, explorer.id);
    await expect(read({ product_id: theirs.id, since: R1, until: R2 })).rejects.toThrow(/outside what this session may read/);
    await expect(read({ todo: w.big.ref })).rejects.toThrow(/outside what this session may read/);
  });

  it("holds a window to its cap and asks for a start", async () => {
    const { mine, explorer } = await aBoard();
    const read = reader(mine.id, explorer.id);
    await expect(read({ since: "2026-08-01", until: "2026-09-02" })).rejects.toThrow(new RegExp(`at most ${MAX_WINDOW_DAYS} days`));
    await expect(read({})).rejects.toThrow(/give `since`/);
    await expect(read({ since: "last week" })).rejects.toThrow(/^read_spend: since must be an ISO date or time/);
    expect((await read({ since: "2026-08-01", until: "2026-09-01" })).totalUsd).toBe(0);
  });

  it("refuses a Do, on afk itself too", async () => {
    const { mine } = await aBoard();
    process.env.AFK_HISTORY_PLATFORM = mine.slug;
    const todo = await createTodo(mine.id, "Gets built", BY_HUMAN);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await expect(reader(mine.id, doRow.id)({ since: R1, until: R2 })).rejects.toThrow(/^read_spend serves explorations and roles/);
  });
});
